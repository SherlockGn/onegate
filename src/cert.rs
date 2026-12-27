use crate::client::https_get;
use crate::config::Config;
use crate::db::now_ms;
use anyhow::{anyhow, Result};
use chrono::{DateTime, Utc};
use serde_json::{json, Value};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant, SystemTime, };

const CERT_URL: &str = "https://local-ip.sh/server.pem";
const KEY_URL: &str = "https://local-ip.sh/server.key";
const RENEW_WITHIN_MS: i64 = 60 * 60 * 1000;
const RETRY_INTERVAL: Duration = Duration::from_secs(15 * 60);
const MAX_TIMEOUT_MS: u64 = 2_147_483_647;
const FILE_CHECK_INTERVAL: Duration = Duration::from_secs(60);
const HTTPS_RETRY_INTERVAL: Duration = Duration::from_secs(60);

#[derive(Clone, Debug)]
pub struct CertInfo {
    pub cn: Option<String>,
    pub issuer: String,
    pub subject: String,
    pub valid_from: String,
    pub valid_to: String,
    pub valid_to_ms: i64,
    pub days_left: i64,
}

impl CertInfo {
    pub fn to_json(&self) -> Value {
        json!({
            "cn": self.cn,
            "issuer": self.issuer,
            "subject": self.subject,
            "validFrom": self.valid_from,
            "validTo": self.valid_to,
            "daysLeft": self.days_left
        })
    }
}

#[derive(Clone, Debug)]
pub struct Material {
    pub key: Vec<u8>,
    pub cert: Vec<u8>,
    pub info: CertInfo,
    pub cert_modified: Option<SystemTime>,
    pub key_modified: Option<SystemTime>,
}

fn iso(seconds: i64) -> String {
    match DateTime::<Utc>::from_timestamp(seconds, 0) {
        Some(dt) => dt.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string(),
        None => String::new(),
    }
}

fn oid_short(oid: &str) -> String {
    match oid {
        "2.5.4.3" => "CN".into(),
        "2.5.4.6" => "C".into(),
        "2.5.4.7" => "L".into(),
        "2.5.4.8" => "ST".into(),
        "2.5.4.10" => "O".into(),
        "2.5.4.11" => "OU".into(),
        "1.2.840.113549.1.9.1" => "emailAddress".into(),
        other => other.to_string(),
    }
}

fn name_lines(name: &x509_parser::x509::X509Name<'_>) -> Vec<String> {
    name.iter()
        .flat_map(|rdn| rdn.iter())
        .map(|attr| {
            let key = oid_short(&attr.attr_type().to_id_string());
            let value = match attr.as_str() {
                Ok(text) => text.to_string(),
                Err(_) => String::new(),
            };
            format!("{}={}", key, value)
        })
        .collect()
}

pub fn certificate_info(pem: &[u8]) -> Result<CertInfo> {
    let ders: Vec<_> = rustls_pemfile::certs(&mut io::Cursor::new(pem))
        .collect::<Result<Vec<_>, _>>()?;
    let der = match ders.first() {
        Some(der) => der.to_vec(),
        None => pem.to_vec(),
    };
    let (_, cert) = x509_parser::parse_x509_certificate(&der)
        .map_err(|err| anyhow!("invalid certificate: {}", err))?;
    let subject_lines = name_lines(&cert.subject());
    let issuer_lines: Vec<String> = name_lines(&cert.issuer())
        .into_iter()
        .map(|line| line.trim().to_string())
        .filter(|line| !line.is_empty())
        .collect();
    let cn = subject_lines
        .iter()
        .find(|line| line.starts_with("CN="))
        .map(|line| line[3..].trim().to_string());
    let valid_from_ts = cert.validity().not_before.timestamp();
    let valid_to_ts = cert.validity().not_after.timestamp();
    let valid_to_ms = valid_to_ts * 1000;
    let days_left = (valid_to_ms - now_ms()).div_euclid(24 * 60 * 60 * 1000);
    Ok(CertInfo {
        cn,
        issuer: issuer_lines.join(", "),
        subject: subject_lines.join(", "),
        valid_from: iso(valid_from_ts),
        valid_to: iso(valid_to_ts),
        valid_to_ms,
        days_left,
    })
}

pub fn build_server_config(key: &[u8], cert: &[u8]) -> Result<Arc<rustls::ServerConfig>> {
    let certs: Vec<rustls::pki_types::CertificateDer<'static>> =
        rustls_pemfile::certs(&mut io::Cursor::new(cert))
            .collect::<Result<Vec<_>, _>>()?;
    let key = rustls_pemfile::private_key(&mut io::Cursor::new(key))?
        .ok_or_else(|| anyhow!("no private key found in the certificate key file"))?;
    let mut config = rustls::ServerConfig::builder_with_provider(Arc::new(
        rustls::crypto::ring::default_provider(),
    ))
    .with_safe_default_protocol_versions()?
    .with_no_client_auth()
    .with_single_cert(certs, key)?;
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    Ok(Arc::new(config))
}

pub type HttpsConfigHandle = Arc<RwLock<Option<Arc<rustls::ServerConfig>>>>;

struct CertState {
    current: Option<Material>,
    last_attempt: Option<Instant>,
}

pub struct CertManager {
    pub manual: bool,
    key_file: PathBuf,
    cert_file: PathBuf,
    state: Mutex<CertState>,
    pub https_config: HttpsConfigHandle,
    pub info: Arc<RwLock<Option<CertInfo>>>,
    running: AtomicBool,
}

fn file_modified(file: &Path) -> Option<SystemTime> {
    fs::metadata(file).ok().and_then(|meta| meta.modified().ok())
}

fn write_atomic(file: &Path, data: &[u8]) -> io::Result<()> {
    if let Some(parent) = file.parent() {
        fs::create_dir_all(parent)?;
    }
    let mut temporary = file.as_os_str().to_os_string();
    temporary.push(".new");
    let temporary = PathBuf::from(temporary);
    fs::write(&temporary, data)?;
    fs::rename(&temporary, file)
}

fn http_date(time: SystemTime) -> String {
    let dt: DateTime<Utc> = time.into();
    dt.format("%a, %d %b %Y %H:%M:%S GMT").to_string()
}

fn read_material_files(key_file: &Path, cert_file: &Path) -> io::Result<Material> {
    let cert = fs::read(cert_file)?;
    let key = fs::read(key_file)?;
    let info = certificate_info(&cert).map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err.to_string()))?;
    Ok(Material {
        key,
        cert,
        info,
        cert_modified: file_modified(cert_file),
        key_modified: file_modified(key_file),
    })
}

impl CertManager {
    pub fn new(config: &Config) -> CertManager {
        let manual = !config.https.local_ip_sh
            && config.https.key_file.is_some()
            && config.https.cert_file.is_some();
        let default_dir = config.data_dir.join("certs");
        let key_file = config
            .https
            .key_file
            .clone()
            .unwrap_or_else(|| default_dir.join("server.key"));
        let cert_file = config
            .https
            .cert_file
            .clone()
            .unwrap_or_else(|| default_dir.join("server.pem"));
        CertManager {
            manual,
            key_file,
            cert_file,
            state: Mutex::new(CertState { current: None, last_attempt: None }),
            https_config: Arc::new(RwLock::new(None)),
            info: Arc::new(RwLock::new(None)),
            running: AtomicBool::new(false),
        }
    }

    pub fn info(&self) -> Option<CertInfo> {
        self.info.read().unwrap().clone()
    }

    pub fn mark_running(&self) {
        self.running.store(true, Ordering::SeqCst);
    }

    fn current(&self) -> Option<Material> {
        self.state.lock().unwrap().current.clone()
    }

    fn install(&self, material: &Material) -> Result<()> {
        let config = build_server_config(&material.key, &material.cert)?;
        *self.https_config.write().unwrap() = Some(config);
        *self.info.write().unwrap() = Some(material.info.clone());
        if self.running.load(Ordering::SeqCst) {
            println!("The new certificate is in use");
        }
        Ok(())
    }

    fn is_expiring_soon(&self) -> bool {
        match self.current() {
            None => true,
            Some(material) => material.info.valid_to_ms - now_ms() < RENEW_WITHIN_MS,
        }
    }

    fn renewal_delay_ms(&self) -> i64 {
        match self.current() {
            None => 0,
            Some(material) => material.info.valid_to_ms - RENEW_WITHIN_MS - now_ms(),
        }
    }

    async fn reload_if_changed(&self) -> bool {
        let Some(modified) = file_modified(&self.cert_file) else { return false };
        let Some(key_modified) = file_modified(&self.key_file) else { return false };
        if let Some(current) = &self.current() {
            if current.cert_modified == Some(modified) && current.key_modified == Some(key_modified) {
                return false;
            }
        }
        match read_material_files(&self.key_file, &self.cert_file) {
            Ok(material) => {
                self.state.lock().unwrap().current = Some(material.clone());
                if let Err(err) = self.install(&material) {
                    eprintln!("{}", err);
                    return false;
                }
                println!("Certificate reloaded from {}", self.cert_file.display());
                true
            }
            Err(err) => {
                eprintln!("{}", err);
                false
            }
        }
    }

    async fn download(&self, force: bool) -> Result<bool, String> {
        let modified = if force { None } else { file_modified(&self.cert_file) };
        let mut headers: Vec<(&str, &str)> = Vec::new();
        let date;
        if let Some(time) = modified {
            date = http_date(time);
            headers.push(("if-modified-since", date.as_str()));
        }
        let (status, cert) = https_get(CERT_URL, &headers).await?;
        if status == 304 {
            return Ok(false);
        }
        if status != 200 {
            return Err(format!("{} answered {}", CERT_URL, status));
        }
        let (key_status, key) = https_get(KEY_URL, &[]).await?;
        if key_status != 200 {
            return Err(format!("{} answered {}", KEY_URL, key_status));
        }
        let cert = cert.to_vec();
        let key = key.to_vec();
        write_atomic(&self.cert_file, &cert).map_err(|err| err.to_string())?;
        write_atomic(&self.key_file, &key).map_err(|err| err.to_string())?;
        let info = certificate_info(&cert).map_err(|err| err.to_string())?;
        let material = Material {
            key,
            cert,
            info: info.clone(),
            cert_modified: file_modified(&self.cert_file),
            key_modified: file_modified(&self.key_file),
        };
        self.state.lock().unwrap().current = Some(material.clone());
        self.install(&material).map_err(|err| err.to_string())?;
        println!(
            "Certificate downloaded from local-ip.sh (CN {}, valid until {})",
            info.cn.clone().unwrap_or_else(|| "null".to_string()),
            info.valid_to.get(..10).unwrap_or(&info.valid_to)
        );
        Ok(true)
    }

    async fn renew(&self) {
        {
            let state = self.state.lock().unwrap();
            if let Some(last) = state.last_attempt {
                if last.elapsed() < RETRY_INTERVAL {
                    return;
                }
            }
        }
        self.state.lock().unwrap().last_attempt = Some(Instant::now());
        match self.download(false).await {
            Ok(true) => {}
            Ok(false) => println!(
                "The local-ip.sh certificate has not changed yet, keeping the cached one"
            ),
            Err(err) => {
                eprintln!("Could not renew the certificate: {}", err);
                if self.current().is_some() {
                    eprintln!("Keeping the certificate already in use");
                }
            }
        }
    }

    pub async fn check(&self) {
        if self.manual {
            self.reload_if_changed().await;
            return;
        }
        if self.current().is_none() {
            self.renew().await;
        }
    }

    pub async fn start(&self) -> Result<Option<Material>> {
        if self.manual {
            let material = match read_material_files(&self.key_file, &self.cert_file) {
                Ok(material) => material,
                Err(err) if err.kind() == io::ErrorKind::NotFound => {
                    let missing = if !self.cert_file.exists() {
                        &self.cert_file
                    } else {
                        &self.key_file
                    };
                    return Err(anyhow!(
                        "The certificate file {} does not exist. Set https.localIpSh to true to use the local-ip.sh certificate, or point https.key and https.cert at your own PEM files.",
                        missing.display()
                    ));
                }
                Err(err) => return Err(err.into()),
            };
            self.state.lock().unwrap().current = Some(material.clone());
            self.install(&material)?;
            return Ok(Some(material));
        }
        match read_material_files(&self.key_file, &self.cert_file) {
            Ok(material) => {
                self.state.lock().unwrap().current = Some(material.clone());
                println!(
                    "Using the cached local-ip.sh certificate (CN {})",
                    material.info.cn.clone().unwrap_or_else(|| "null".to_string())
                );
            }
            Err(err) if err.kind() == io::ErrorKind::NotFound => {}
            Err(err) => eprintln!("Could not read the cached certificate: {}", err),
        }
        if self.is_expiring_soon() {
            self.state.lock().unwrap().last_attempt = Some(Instant::now());
            let force = self.current().is_none();
            if let Err(err) = self.download(force).await {
                if self.current().is_none() {
                    return Err(anyhow!(err));
                }
                eprintln!("Could not renew the certificate: {}", err);
            }
        }
        let current = self.current();
        if let Some(material) = &current {
            self.install(material)?;
        }
        Ok(current)
    }

    pub fn spawn_scheduler(self: &Arc<Self>) {
        let manager = self.clone();
        tokio::spawn(async move {
            if manager.manual {
                loop {
                    tokio::time::sleep(FILE_CHECK_INTERVAL).await;
                    manager.check().await;
                }
            } else {
                loop {
                    let wait = manager.renewal_delay_ms();
                    if wait > 0 {
                        let sleep_ms = (wait as u64).min(MAX_TIMEOUT_MS);
                        tokio::time::sleep(Duration::from_millis(sleep_ms)).await;
                        continue;
                    }
                    let last = manager.state.lock().unwrap().last_attempt;
                    if let Some(last) = last {
                        let elapsed = last.elapsed();
                        if elapsed < RETRY_INTERVAL {
                            tokio::time::sleep(RETRY_INTERVAL - elapsed).await;
                            continue;
                        }
                    }
                    manager.renew().await;
                }
            }
        });
    }
}

pub fn https_retry_interval() -> Duration {
    HTTPS_RETRY_INTERVAL
}
