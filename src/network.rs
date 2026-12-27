use crate::cert::CertInfo;
use serde_json::{json, Value};
use std::net::{IpAddr, Ipv4Addr, UdpSocket};

pub fn is_private_ipv4(address: Ipv4Addr) -> bool {
    let o = address.octets();
    o[0] == 10 || (o[0] == 192 && o[1] == 168) || (o[0] == 172 && (16..=31).contains(&o[1]))
}

pub fn is_private(address: IpAddr) -> bool {
    match address {
        IpAddr::V4(v4) => is_private_ipv4(v4),
        IpAddr::V6(v6) => v6.to_ipv4_mapped().map(is_private_ipv4).unwrap_or(false),
    }
}

fn normalize(address: IpAddr) -> String {
    match address {
        IpAddr::V6(v6) => v6
            .to_ipv4_mapped()
            .map(|v4| v4.to_string())
            .unwrap_or_else(|| address.to_string()),
        _ => address.to_string(),
    }
}

pub fn lan_addresses() -> Vec<String> {
    let mut found = Vec::new();
    if let Ok(sock) = UdpSocket::bind("0.0.0.0:0") {
        if sock.connect("8.8.8.8:80").is_ok() {
            if let Ok(local) = sock.local_addr() {
                if let IpAddr::V4(v4) = local.ip() {
                    if is_private_ipv4(v4) {
                        found.push(v4.to_string());
                    }
                }
            }
        }
    }
    found
}

pub fn lan_address(local_ip: Option<IpAddr>) -> Option<String> {
    if let Some(ip) = local_ip {
        if is_private(ip) {
            return Some(normalize(ip));
        }
    }
    lan_addresses().into_iter().next()
}

pub fn local_ip_host(ip: &Option<String>) -> Option<String> {
    ip.as_ref()
        .map(|address| format!("{}.local-ip.sh", address.replace('.', "-")))
}

pub fn network_info(
    local_ip: Option<IpAddr>,
    secure: bool,
    http_port: Option<u16>,
    https_port: Option<u16>,
    certificate: Option<&CertInfo>,
) -> Value {
    let ip = lan_address(local_ip);
    let host = local_ip_host(&ip);
    let target = ip.clone().or_else(|| host.clone());
    let http = match (http_port, &target) {
        (Some(port), Some(target)) => Some(format!("http://{}:{}", target, port)),
        _ => None,
    };
    let https = match (https_port, &target) {
        (Some(port), Some(target)) => Some(format!("https://{}:{}", target, port)),
        _ => None,
    };
    let http_host = match (http_port, &host) {
        (Some(port), Some(host)) => Some(format!("http://{}:{}", host, port)),
        _ => None,
    };
    let https_host = match (https_port, &host) {
        (Some(port), Some(host)) => Some(format!("https://{}:{}", host, port)),
        _ => None,
    };
    json!({
        "ip": ip,
        "host": host,
        "secure": secure,
        "http": http,
        "https": https,
        "httpHost": http_host,
        "httpsHost": https_host,
        "certificate": certificate.map(|info| info.to_json())
    })
}
