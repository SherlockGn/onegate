use anyhow::{anyhow, Result};
use serde_json::{json, Map, Value};
use std::path::PathBuf;

pub const BUILTIN_TEST_APP: &str = "builtin:testapp";
pub const CONFIG_FILES: [&str; 2] = ["config.json5", "config.local.json5"];

#[derive(Clone, Debug)]
pub struct HttpConfig {
    pub enabled: bool,
    pub port: u16,
}

#[derive(Clone, Debug)]
pub struct HttpsConfig {
    pub enabled: bool,
    pub port: u16,
    pub key: Option<String>,
    pub cert: Option<String>,
    pub local_ip_sh: bool,
    pub key_file: Option<PathBuf>,
    pub cert_file: Option<PathBuf>,
}

#[derive(Clone, Debug)]
pub struct Config {
    pub root_dir: PathBuf,
    pub data_dir: PathBuf,
    pub host: String,
    pub http: HttpConfig,
    pub https: HttpsConfig,
    pub max_snapshot_bytes: usize,
}

pub fn root_dir() -> PathBuf {
    if let Ok(dir) = std::env::var("ONEGATE_ROOT") {
        if !dir.is_empty() {
            return PathBuf::from(dir);
        }
    }
    std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
}

fn defaults() -> Value {
    json!({
        "host": "0.0.0.0",
        "http": { "enabled": true, "port": 47823 },
        "https": { "enabled": false, "port": 47824, "key": null, "cert": null, "localIpSh": false },
        "maxSnapshotMB": 200
    })
}

fn merge_config(base: Value, override_value: &Value) -> Value {
    match (base, override_value) {
        (Value::Object(mut base_map), Value::Object(over_map)) => {
            for (key, value) in over_map {
                let merged = match base_map.get(key) {
                    Some(existing) if existing.is_object() && value.is_object() => {
                        merge_config(existing.clone(), value)
                    }
                    _ => value.clone(),
                };
                base_map.insert(key.clone(), merged);
            }
            Value::Object(base_map)
        }
        (_, other) => other.clone(),
    }
}

fn read_config_file(root: &PathBuf, name: &str) -> Result<Option<Value>> {
    let file = root.join(name);
    let text = match std::fs::read_to_string(&file) {
        Ok(text) => text,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(anyhow!("{}", err)),
    };
    let parsed: Value =
        json5::from_str(&text).map_err(|err| anyhow!("{}: {}", name, err))?;
    if !parsed.is_object() {
        return Err(anyhow!("{}: the configuration must be an object", name));
    }
    Ok(Some(parsed))
}

fn as_int(value: Option<&Value>) -> Option<i64> {
    let value = value?;
    if let Some(int) = value.as_i64() {
        return Some(int);
    }
    if let Some(float) = value.as_f64() {
        if float.is_finite() && float.fract() == 0.0 && float.abs() < 9.0e15 {
            return Some(float as i64);
        }
    }
    None
}

fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(flag)) => *flag,
        Some(Value::Number(number)) => number.as_f64().map(|n| n != 0.0).unwrap_or(false),
        Some(Value::String(text)) => !text.is_empty(),
        Some(_) => true,
    }
}

fn check_port(value: Option<&Value>, name: &str, errors: &mut Vec<String>) {
    match as_int(value) {
        Some(port) if (1..=65535).contains(&port) => {}
        _ => errors.push(format!("{} must be an integer between 1 and 65535", name)),
    }
}

pub fn load_config() -> Result<Config> {
    let root = root_dir();
    let data_dir = root.join("data");
    let mut config = defaults();
    for name in CONFIG_FILES {
        if let Some(parsed) = read_config_file(&root, name)? {
            config = merge_config(config, &parsed);
        }
    }
    let object = config.as_object().cloned().unwrap_or_default();
    let mut errors: Vec<String> = Vec::new();

    match object.get("host") {
        Some(Value::String(host)) if !host.trim().is_empty() => {}
        _ => errors.push("host must be a non-empty string".into()),
    }
    for name in ["http", "https"] {
        let Some(Value::Object(block)) = object.get(name) else {
            errors.push(format!("{} must be an object", name));
            continue;
        };
        if !matches!(block.get("enabled"), Some(Value::Bool(_))) {
            errors.push(format!("{}.enabled must be true or false", name));
        }
        check_port(block.get("port"), &format!("{}.port", name), &mut errors);
    }
    if let Some(Value::Object(https)) = object.get("https") {
        if !matches!(https.get("localIpSh"), Some(Value::Bool(_))) {
            errors.push("https.localIpSh must be true or false".into());
        }
        for name in ["key", "cert"] {
            match https.get(name) {
                None | Some(Value::Null) | Some(Value::String(_)) => {}
                _ => errors.push(format!("https.{} must be a file path", name)),
            }
        }
    }
    match object.get("maxSnapshotMB").and_then(|v| v.as_f64()) {
        Some(value) if value > 0.0 => {}
        _ => errors.push("maxSnapshotMB must be a positive number".into()),
    }
    let http_enabled = object
        .get("http")
        .and_then(|v| v.as_object())
        .map(|b| truthy(b.get("enabled")))
        .unwrap_or(false);
    let https_block = object.get("https").and_then(|v| v.as_object());
    let https_enabled = https_block.map(|b| truthy(b.get("enabled"))).unwrap_or(false);
    let local_ip_sh = https_block.map(|b| truthy(b.get("localIpSh"))).unwrap_or(false);
    let key_truthy = https_block.map(|b| truthy(b.get("key"))).unwrap_or(false);
    let cert_truthy = https_block.map(|b| truthy(b.get("cert"))).unwrap_or(false);

    if !http_enabled && !https_enabled {
        errors.push("at least one of http.enabled and https.enabled must be true".into());
    }
    if https_enabled && !local_ip_sh && !(key_truthy && cert_truthy) {
        errors.push(
            "https is enabled but no certificate is configured: set https.key and https.cert, or set https.localIpSh to true".into(),
        );
    }
    if local_ip_sh && (key_truthy || cert_truthy) && errors.is_empty() {
        println!("The local-ip.sh certificate is kept in the files named by https.key and https.cert");
    }
    if !errors.is_empty() {
        return Err(anyhow!("Invalid configuration:\n  - {}", errors.join("\n  - ")));
    }

    let host = object
        .get("host")
        .and_then(|v| v.as_str())
        .unwrap_or("0.0.0.0")
        .to_string();
    let http_block = object.get("http").and_then(|v| v.as_object()).unwrap();
    let https_map = object.get("https").and_then(|v| v.as_object()).unwrap();
    let http_port = as_int(http_block.get("port")).unwrap_or(47823) as u16;
    let https_port = as_int(https_map.get("port")).unwrap_or(47824) as u16;
    let max_mb = object.get("maxSnapshotMB").and_then(|v| v.as_f64()).unwrap_or(200.0);
    let key_string = https_map
        .get("key")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());
    let cert_string = https_map
        .get("cert")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());
    let key_file = key_string.as_ref().map(|key| data_dir.join(key));
    let cert_file = cert_string.as_ref().map(|cert| data_dir.join(cert));

    Ok(Config {
        root_dir: root,
        data_dir,
        host,
        http: HttpConfig {
            enabled: truthy(http_block.get("enabled")),
            port: http_port,
        },
        https: HttpsConfig {
            enabled: truthy(https_map.get("enabled")),
            port: https_port,
            key: key_string,
            cert: cert_string,
            local_ip_sh: truthy(https_map.get("localIpSh")),
            key_file,
            cert_file,
        },
        max_snapshot_bytes: (max_mb * 1024.0 * 1024.0).round() as usize,
    })
}

#[allow(dead_code)]
pub fn object_map(value: &Value) -> Option<&Map<String, Value>> {
    value.as_object()
}
