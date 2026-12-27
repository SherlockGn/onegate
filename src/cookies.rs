use chrono::{DateTime, NaiveDate, NaiveDateTime, Utc};

pub const SESSION_COOKIE: &str = "onegate_sid";
const TEN_YEARS_SECONDS: i64 = 10 * 365 * 24 * 60 * 60;

#[derive(Clone, Debug)]
pub struct Cookie {
    pub name: String,
    pub value: String,
    pub path: String,
    pub expires: Option<i64>,
    pub http_only: bool,
    pub secure: bool,
    pub same_site: Option<String>,
}

pub fn parse_cookie_header(header: Option<&str>) -> Vec<(String, String)> {
    let mut list = Vec::new();
    let Some(header) = header else { return list };
    if header.is_empty() {
        return list;
    }
    for part in header.split(';') {
        let Some(eq) = part.find('=') else { continue };
        list.push((
            part[..eq].trim().to_string(),
            part[eq + 1..].trim().to_string(),
        ));
    }
    list
}

pub fn strip_cookie(header: Option<&str>, name: &str) -> String {
    parse_cookie_header(header)
        .into_iter()
        .filter(|(cookie_name, _)| cookie_name != name)
        .map(|(cookie_name, value)| format!("{}={}", cookie_name, value))
        .collect::<Vec<_>>()
        .join("; ")
}

pub fn default_path(request_path: &str) -> String {
    if !request_path.starts_with('/') {
        return "/".to_string();
    }
    match request_path.rfind('/') {
        Some(0) | None => "/".to_string(),
        Some(slash) => request_path[..slash].to_string(),
    }
}

fn parse_date_ms(text: &str) -> Option<i64> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(dt) = DateTime::parse_from_rfc2822(trimmed) {
        return Some(dt.timestamp_millis());
    }
    if let Ok(dt) = DateTime::parse_from_rfc3339(trimmed) {
        return Some(dt.timestamp_millis());
    }
    let cleaned = trimmed
        .trim_end_matches("GMT")
        .trim_end_matches("UTC")
        .trim();
    if let Ok(nd) = NaiveDateTime::parse_from_str(cleaned, "%a, %d %b %Y %H:%M:%S") {
        return Some(nd.and_utc().timestamp_millis());
    }
    if let Ok(nd) = NaiveDateTime::parse_from_str(cleaned, "%a, %d-%b-%Y %H:%M:%S") {
        return Some(nd.and_utc().timestamp_millis());
    }
    if let Ok(nd) = NaiveDateTime::parse_from_str(cleaned, "%a %b %d %H:%M:%S %Y") {
        return Some(nd.and_utc().timestamp_millis());
    }
    if let Ok(date) = NaiveDate::parse_from_str(trimmed, "%Y-%m-%d") {
        return Some(date.and_hms_opt(0, 0, 0)?.and_utc().timestamp_millis());
    }
    None
}

pub fn parse_set_cookie(raw: &str, request_path: &str, now: i64) -> Cookie {
    let mut parts = raw.split(';');
    let pair = parts.next().unwrap_or("");
    let (name, value) = match pair.find('=') {
        Some(eq) => (pair[..eq].trim().to_string(), pair[eq + 1..].trim().to_string()),
        None => (String::new(), pair.trim().to_string()),
    };
    let mut cookie = Cookie {
        name,
        value,
        path: default_path(request_path),
        expires: None,
        http_only: false,
        secure: false,
        same_site: None,
    };
    let mut max_age: Option<i64> = None;
    for attribute in parts {
        let (key, value) = match attribute.find('=') {
            Some(eq) => (
                attribute[..eq].trim().to_lowercase(),
                attribute[eq + 1..].trim().to_string(),
            ),
            None => (attribute.trim().to_lowercase(), String::new()),
        };
        if key == "path" && value.starts_with('/') {
            cookie.path = value;
        } else if key == "expires" {
            if let Some(time) = parse_date_ms(&value) {
                cookie.expires = Some(time);
            }
        } else if key == "max-age" && is_integer(&value) {
            max_age = value.parse::<i64>().ok();
        } else if key == "httponly" {
            cookie.http_only = true;
        } else if key == "secure" {
            cookie.secure = true;
        } else if key == "samesite" && !value.is_empty() {
            cookie.same_site = Some(value);
        }
    }
    if let Some(age) = max_age {
        cookie.expires = Some(now.saturating_add(age.saturating_mul(1000)));
    }
    cookie
}

fn is_integer(text: &str) -> bool {
    let trimmed = text.strip_prefix('-').unwrap_or(text);
    !trimmed.is_empty() && trimmed.bytes().all(|b| b.is_ascii_digit())
}

pub fn is_expired(cookie: &Cookie, now: i64) -> bool {
    cookie.expires.map(|expires| expires <= now).unwrap_or(false)
}

pub fn serialize_set_cookie(cookie: &Cookie, secure_request: bool, now: i64) -> String {
    let mut parts = vec![
        format!("{}={}", cookie.name, cookie.value),
        format!("Path={}", cookie.path),
    ];
    if is_expired(cookie, now) {
        parts.push("Max-Age=0".into());
    } else if let Some(expires) = cookie.expires {
        if let Some(dt) = DateTime::<Utc>::from_timestamp_millis(expires) {
            parts.push(format!("Expires={}", dt.format("%a, %d %b %Y %H:%M:%S GMT")));
        }
    }
    if cookie.http_only {
        parts.push("HttpOnly".into());
    }
    let secure = cookie.secure && secure_request;
    if secure {
        parts.push("Secure".into());
    }
    if let Some(same_site) = &cookie.same_site {
        if !same_site.is_empty() && (secure || !same_site.eq_ignore_ascii_case("none")) {
            parts.push(format!("SameSite={}", same_site));
        }
    }
    parts.join("; ")
}

pub fn expire_cookie(name: &str, cookie_path: &str) -> String {
    format!("{}=; Path={}; Max-Age=0", name, cookie_path)
}

pub fn session_cookie(id: &str, https_only: bool) -> String {
    let secure = if https_only { "; Secure" } else { "" };
    format!(
        "{}={}; Path=/; HttpOnly; SameSite=Lax; Max-Age={}{}",
        SESSION_COOKIE, id, TEN_YEARS_SECONDS, secure
    )
}
