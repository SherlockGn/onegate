use bytes::Bytes;
use http_body_util::{BodyExt, Empty};
use hyper::header::HOST;
use hyper::Request;
use hyper_util::rt::TokioIo;
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{ClientConfig, DigitallySignedStruct, SignatureScheme};
use std::net::IpAddr;
use std::sync::Arc;
use std::time::Duration;
use tokio::net::TcpStream;
use url::{Host, Url};

pub trait AsyncStream: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send {}
impl<T: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send> AsyncStream for T {}

pub fn install_crypto() {
    let _ = rustls::crypto::ring::default_provider().install_default();
}

#[derive(Debug)]
struct NoVerify(Arc<rustls::crypto::CryptoProvider>);

impl ServerCertVerifier for NoVerify {
    fn verify_server_cert(
        &self,
        _end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls12_signature(
            message,
            cert,
            dss,
            &self.0.signature_verification_algorithms,
        )
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls13_signature(
            message,
            cert,
            dss,
            &self.0.signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.0.signature_verification_algorithms.supported_schemes()
    }
}

pub fn insecure_client_config() -> Arc<ClientConfig> {
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let verifier = Arc::new(NoVerify(provider.clone()));
    let config = ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .expect("tls versions")
        .dangerous()
        .with_custom_certificate_verifier(verifier)
        .with_no_client_auth();
    Arc::new(config)
}

pub fn verified_client_config() -> Arc<ClientConfig> {
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let mut roots = rustls::RootCertStore::empty();
    roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    let config = ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .expect("tls versions")
        .with_root_certificates(roots)
        .with_no_client_auth();
    Arc::new(config)
}

pub fn server_name_for(host: &Host<&str>) -> Result<ServerName<'static>, String> {
    match host {
        Host::Domain(domain) => ServerName::try_from(domain.to_string()).map_err(|e| e.to_string()),
        Host::Ipv4(ip) => Ok(ServerName::IpAddress((*ip).into())),
        Host::Ipv6(ip) => Ok(ServerName::IpAddress((*ip).into())),
    }
}

pub fn host_header(url: &Url) -> String {
    let host = match url.host() {
        Some(Host::Domain(d)) => d.to_string(),
        Some(Host::Ipv4(ip)) => ip.to_string(),
        Some(Host::Ipv6(ip)) => format!("[{}]", ip),
        None => String::new(),
    };
    match url.port() {
        Some(port) => format!("{}:{}", host, port),
        None => host,
    }
}

pub async fn connect_upstream(url: &Url) -> Result<Box<dyn AsyncStream>, String> {
    let port = url
        .port_or_known_default()
        .ok_or_else(|| "unknown port".to_string())?;
    let host = url.host().ok_or_else(|| "missing host".to_string())?;
    let tcp = match host {
        Host::Domain(domain) => TcpStream::connect((domain, port)).await,
        Host::Ipv4(ip) => TcpStream::connect((ip, port)).await,
        Host::Ipv6(ip) => TcpStream::connect((ip, port)).await,
    }
    .map_err(|err| err.to_string())?;
    if url.scheme() == "https" {
        let name = match url.host() {
            Some(host) => server_name_for(&host)?,
            None => return Err("missing host".to_string()),
        };
        let tls = tokio_rustls::TlsConnector::from(insecure_client_config())
            .connect(name, tcp)
            .await
            .map_err(|err| err.to_string())?;
        Ok(Box::new(tls))
    } else {
        Ok(Box::new(tcp))
    }
}

pub fn path_and_query(url: &Url) -> String {
    match url.query() {
        Some(query) => format!("{}?{}", url.path(), query),
        None => url.path().to_string(),
    }
}

pub async fn https_get(url_str: &str, headers: &[(&str, &str)]) -> Result<(u16, Bytes), String> {
    let url = Url::parse(url_str).map_err(|err| err.to_string())?;
    match tokio::time::timeout(Duration::from_secs(30), https_get_inner(url, headers)).await {
        Ok(result) => result,
        Err(_) => Err("the request timed out".to_string()),
    }
}

async fn https_get_inner(url: Url, headers: &[(&str, &str)]) -> Result<(u16, Bytes), String> {
    let port = url.port_or_known_default().ok_or("unknown port")?;
    let host = url.host().ok_or("missing host")?;
    let tcp = match host {
        Host::Domain(domain) => TcpStream::connect((domain, port)).await,
        Host::Ipv4(ip) => TcpStream::connect((ip, port)).await,
        Host::Ipv6(ip) => TcpStream::connect((ip, port)).await,
    }
    .map_err(|err| err.to_string())?;
    let name = server_name_for(&url.host().ok_or("missing host")?)?;
    let tls = tokio_rustls::TlsConnector::from(verified_client_config())
        .connect(name, tcp)
        .await
        .map_err(|err| err.to_string())?;
    let (mut sender, conn) = hyper::client::conn::http1::handshake(TokioIo::new(tls))
        .await
        .map_err(|err| err.to_string())?;
    tokio::spawn(async move {
        let _ = conn.await;
    });
    let uri: hyper::Uri = path_and_query(&url).parse().map_err(|err: hyper::http::uri::InvalidUri| err.to_string())?;
    let mut builder = Request::builder()
        .method("GET")
        .uri(uri)
        .header(HOST, host_header(&url));
    for (key, value) in headers {
        builder = builder.header(*key, *value);
    }
    let request = builder
        .body(Empty::<Bytes>::new())
        .map_err(|err| err.to_string())?;
    let response = sender
        .send_request(request)
        .await
        .map_err(|err| err.to_string())?;
    let status = response.status().as_u16();
    let body = response
        .into_body()
        .collect()
        .await
        .map_err(|err| err.to_string())?
        .to_bytes();
    Ok((status, body))
}

pub fn is_ip(text: &str) -> bool {
    text.parse::<IpAddr>().is_ok()
}
