use crate::client::{connect_upstream, host_header, path_and_query};
use crate::cookies::{
    expire_cookie, parse_cookie_header, parse_set_cookie, serialize_set_cookie, strip_cookie, Cookie,
    SESSION_COOKIE,
};
use crate::db::{now_ms, Db, Session};
use crate::http_util::{
    build_response, empty_body, full_body, AppResult, BoxErr, HttpError, ResBody,
};
use crate::apps::App;
use bytes::Bytes;
use http_body_util::combinators::UnsyncBoxBody;
use http_body_util::{BodyExt, Empty};
use hyper::body::{Frame, Incoming};
use hyper::header::{HeaderMap, HeaderValue, HOST};
use hyper::{Method, Request, Response};
use hyper_util::rt::TokioIo;
use std::collections::{HashMap, VecDeque};
use std::io::Read;
use std::net::IpAddr;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use std::time::{Duration, Instant};
use url::Url;

pub type OutBody = UnsyncBoxBody<Bytes, BoxErr>;

const HOP_BY_HOP: [&str; 9] = [
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "proxy-connection",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
];

fn is_hop_by_hop(name: &str) -> bool {
    HOP_BY_HOP.contains(&name)
}

const ENCODE_SET: &percent_encoding::AsciiSet = &percent_encoding::CONTROLS
    .add(b' ')
    .add(b'"')
    .add(b'#')
    .add(b'$')
    .add(b'%')
    .add(b'&')
    .add(b'\'')
    .add(b'(')
    .add(b')')
    .add(b'*')
    .add(b'+')
    .add(b',')
    .add(b'/')
    .add(b':')
    .add(b';')
    .add(b'<')
    .add(b'=')
    .add(b'>')
    .add(b'?')
    .add(b'@')
    .add(b'[')
    .add(b'\\')
    .add(b']')
    .add(b'^')
    .add(b'`')
    .add(b'{')
    .add(b'|')
    .add(b'}');

pub fn encode_uri_component(text: &str) -> String {
    percent_encoding::utf8_percent_encode(text, ENCODE_SET).to_string()
}

#[derive(Clone, Debug)]
pub struct ConnInfo {
    pub tls: bool,
    pub remote_ip: String,
    pub local_ip: Option<IpAddr>,
}

pub fn header_value(text: &str) -> HeaderValue {
    HeaderValue::from_bytes(text.as_bytes()).unwrap_or_else(|_| {
        let lossy: Vec<u8> = text
            .chars()
            .map(|ch| if ch.is_ascii() { ch as u8 } else { b'?' })
            .collect();
        HeaderValue::from_bytes(&lossy).unwrap_or_else(|_| HeaderValue::from_static(""))
    })
}

fn upstream_headers(req: &Request<Incoming>, app: &App, conn: &ConnInfo) -> HeaderMap {
    let mut headers = HeaderMap::new();
    for (name, value) in req.headers() {
        if !is_hop_by_hop(name.as_str()) {
            headers.append(name.clone(), value.clone());
        }
    }
    let cookie_header = req.headers().get("cookie").and_then(|value| value.to_str().ok());
    let stripped = strip_cookie(cookie_header, SESSION_COOKIE);
    headers.remove("cookie");
    if !stripped.is_empty() {
        headers.insert("cookie", header_value(&stripped));
    }
    headers.remove("x-onegate-app-name");
    if app.builtin {
        headers.insert("x-onegate-app-name", header_value(&encode_uri_component(&app.name)));
    }
    if let Some(accept_encoding) = headers
        .get("accept-encoding")
        .and_then(|value| value.to_str().ok())
        .map(|text| text.to_string())
    {
        let filtered = accept_encoding
            .split(',')
            .map(|token| token.trim())
            .filter(|token| {
                let base = token.split(';').next().unwrap_or("");
                matches!(base, "gzip" | "deflate" | "br")
            })
            .collect::<Vec<_>>()
            .join(", ");
        headers.remove("accept-encoding");
        headers.insert("accept-encoding", header_value(&filtered));
    }
    let forwarded_for = headers
        .get("x-forwarded-for")
        .and_then(|value| value.to_str().ok())
        .map(|text| text.to_string())
        .filter(|text| !text.is_empty());
    let combined = match forwarded_for {
        Some(previous) => format!("{}, {}", previous, conn.remote_ip),
        None => conn.remote_ip.clone(),
    };
    headers.insert("x-forwarded-for", header_value(&combined));
    headers.insert(
        "x-forwarded-proto",
        HeaderValue::from_static(if conn.tls { "https" } else { "http" }),
    );
    if !headers.contains_key(HOST) {
        headers.insert(HOST, header_value(&host_header(&app.url)));
    }
    headers
}

fn rewrite_location(location: &str, app: &App) -> String {
    let Ok(joined) = app.url.join(location) else {
        return location.to_string();
    };
    let same_origin = joined.scheme() == app.url.scheme()
        && joined.host_str() == app.url.host_str()
        && joined.port_or_known_default() == app.url.port_or_known_default();
    if !same_origin {
        return location.to_string();
    }
    let mut out = joined.path().to_string();
    if let Some(query) = joined.query() {
        out.push('?');
        out.push_str(query);
    }
    if let Some(fragment) = joined.fragment() {
        out.push('#');
        out.push_str(fragment);
    }
    out
}

fn should_inject(
    method: &Method,
    status: u16,
    sec_fetch_dest: Option<&str>,
    response_headers: &HeaderMap,
) -> bool {
    let content_type = response_headers
        .get("content-type")
        .and_then(|value| value.to_str().ok())
        .unwrap_or("");
    let encoding = response_headers
        .get("content-encoding")
        .and_then(|value| value.to_str().ok());
    let dest_ok = match sec_fetch_dest {
        None => true,
        Some(dest) => dest == "document",
    };
    let encoding_ok = match encoding {
        None => true,
        Some(encoding) => matches!(encoding, "gzip" | "deflate" | "br"),
    };
    method == Method::GET && status == 200 && content_type.starts_with("text/html") && dest_ok && encoding_ok
}

fn find_last_ci(data: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || needle.len() > data.len() {
        return None;
    }
    for index in (0..=data.len() - needle.len()).rev() {
        if data[index..index + needle.len()]
            .iter()
            .zip(needle.iter())
            .all(|(a, b)| a.to_ascii_lowercase() == *b)
        {
            return Some(index);
        }
    }
    None
}

fn find_first_sub(data: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || needle.len() > data.len() {
        return None;
    }
    (0..=data.len() - needle.len()).find(|&index| &data[index..index + needle.len()] == needle)
}

fn inject_fab(body: Vec<u8>, tag: &[u8]) -> Vec<u8> {
    match find_last_ci(&body, b"</body>") {
        Some(at) => {
            let mut out = Vec::with_capacity(body.len() + tag.len());
            out.extend_from_slice(&body[..at]);
            out.extend_from_slice(tag);
            out.extend_from_slice(&body[at..]);
            out
        }
        None => {
            let mut out = body;
            out.extend_from_slice(tag);
            out
        }
    }
}

fn has_manifest_rel(lower: &[u8]) -> bool {
    let mut index = 0usize;
    while index + 3 <= lower.len() {
        if &lower[index..index + 3] == b"rel" {
            let mut cursor = index + 3;
            while cursor < lower.len() && matches!(lower[cursor], b' ' | b'\t' | b'\n' | b'\r' | 0x0b | 0x0c) {
                cursor += 1;
            }
            if lower.get(cursor) == Some(&b'=') {
                cursor += 1;
                while cursor < lower.len() && matches!(lower[cursor], b' ' | b'\t' | b'\n' | b'\r' | 0x0b | 0x0c) {
                    cursor += 1;
                }
                if matches!(lower.get(cursor), Some(b'"') | Some(b'\'')) {
                    cursor += 1;
                }
                if lower[cursor.min(lower.len())..].starts_with(b"manifest") {
                    return true;
                }
            }
        }
        index += 1;
    }
    false
}

const MANIFEST_TAG: &[u8] = b"<link rel=\"manifest\" href=\"/__gw/manifest.webmanifest\">";

fn inject_manifest(body: Vec<u8>) -> Vec<u8> {
    let lower: Vec<u8> = body.iter().map(|b| b.to_ascii_lowercase()).collect();
    if has_manifest_rel(&lower) {
        return body;
    }
    let insert_at = find_first_sub(&lower, b"</head>")
        .or_else(|| find_last_ci(&lower, b"</body>"));
    match insert_at {
        Some(at) => {
            let mut out = Vec::with_capacity(body.len() + MANIFEST_TAG.len());
            out.extend_from_slice(&body[..at]);
            out.extend_from_slice(MANIFEST_TAG);
            out.extend_from_slice(&body[at..]);
            out
        }
        None => {
            let mut out = body;
            out.extend_from_slice(MANIFEST_TAG);
            out
        }
    }
}

fn fab_tag(session: &Session) -> Vec<u8> {
    let mut tag = String::from("<script src=\"/__gw/fab.js\"");
    if let Some(edge) = &session.fab_edge {
        if !edge.is_empty() {
            let ratio = session.fab_ratio.unwrap_or(0.0);
            tag.push_str(&format!(" data-edge=\"{}\" data-ratio=\"{}\"", edge, ratio));
        }
    }
    tag.push_str("></script>");
    tag.into_bytes()
}

fn decode(encoding: &str, raw: &[u8]) -> AppResult<Vec<u8>> {
    let mut out = Vec::new();
    let result = match encoding {
        "gzip" => {
            let mut decoder = flate2::read::GzDecoder::new(raw);
            decoder.read_to_end(&mut out)
        }
        "deflate" => {
            let mut decoder = flate2::read::ZlibDecoder::new(raw);
            decoder.read_to_end(&mut out)
        }
        "br" => {
            let mut decoder = brotli::Decompressor::new(raw, 4096);
            decoder.read_to_end(&mut out)
        }
        _ => {
            out.extend_from_slice(raw);
            Ok(out.len())
        }
    };
    result.map_err(|err| HttpError::new(500, err.to_string()))?;
    Ok(out)
}

type Sender = hyper::client::conn::http1::SendRequest<OutBody>;

const POOL_IDLE_TIMEOUT: Duration = Duration::from_secs(60);
const POOL_MAX_IDLE_PER_KEY: usize = 16;

struct Pool {
    idle: Mutex<HashMap<String, VecDeque<(Sender, Instant)>>>,
}

impl Pool {
    fn new() -> Pool {
        Pool { idle: Mutex::new(HashMap::new()) }
    }

    fn put(&self, key: String, sender: Sender) {
        let mut idle = self.idle.lock().unwrap();
        let list = idle.entry(key).or_default();
        while list.len() >= POOL_MAX_IDLE_PER_KEY {
            list.pop_front();
        }
        list.push_back((sender, Instant::now()));
    }

    async fn checkout(&self, key: &str) -> Option<Sender> {
        loop {
            let entry = {
                let mut idle = self.idle.lock().unwrap();
                idle.get_mut(key).and_then(|list| list.pop_back())
            };
            let (mut sender, since) = entry?;
            if since.elapsed() > POOL_IDLE_TIMEOUT {
                continue;
            }
            match tokio::time::timeout(Duration::from_millis(100), sender.ready()).await {
                Ok(Ok(())) => return Some(sender),
                _ => continue,
            }
        }
    }
}

struct PooledBody {
    inner: Incoming,
    sender: Option<Sender>,
    key: String,
    pool: Arc<Pool>,
}

impl hyper::body::Body for PooledBody {
    type Data = Bytes;
    type Error = BoxErr;

    fn poll_frame(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, BoxErr>>> {
        let this = self.get_mut();
        match Pin::new(&mut this.inner).poll_frame(cx) {
            Poll::Pending => Poll::Pending,
            Poll::Ready(Some(Ok(frame))) => Poll::Ready(Some(Ok(frame))),
            Poll::Ready(Some(Err(err))) => {
                this.sender = None;
                Poll::Ready(Some(Err(Box::new(err) as BoxErr)))
            }
            Poll::Ready(None) => {
                if let Some(sender) = this.sender.take() {
                    this.pool.put(this.key.clone(), sender);
                }
                Poll::Ready(None)
            }
        }
    }
}

#[derive(Clone)]
pub struct Proxy {
    db: Arc<Db>,
    pool: Arc<Pool>,
}

impl Proxy {
    pub fn new(db: Arc<Db>) -> Proxy {
        Proxy { db, pool: Arc::new(Pool::new()) }
    }

    async fn open_upstream(
        &self,
        app: &App,
    ) -> AppResult<(hyper::client::conn::http1::SendRequest<OutBody>, )> {
        let io = connect_upstream(&app.url)
            .await
            .map_err(|err| HttpError::new(502, format!("{} is unreachable: {}", app.name, err)))?;
        let (sender, conn) = hyper::client::conn::http1::handshake(TokioIo::new(io))
            .await
            .map_err(|err| HttpError::new(502, format!("{} is unreachable: {}", app.name, err)))?;
        tokio::spawn(async move {
            let _ = conn.await;
        });
        Ok((sender,))
    }

    pub async fn forward(
        &self,
        req: Request<Incoming>,
        conn: &ConnInfo,
        session: &Session,
        app: &App,
    ) -> AppResult<Response<ResBody>> {
        let method = req.method().clone();
        let path_and_query_text = req
            .uri()
            .path_and_query()
            .map(|pq| pq.as_str().to_string())
            .unwrap_or_else(|| "/".to_string());
        let request_path = req.uri().path().to_string();
        let sec_fetch_dest = req
            .headers()
            .get("sec-fetch-dest")
            .and_then(|value| value.to_str().ok())
            .map(|text| text.to_string());
        let headers = upstream_headers(&req, app, conn);
        let pool_key = format!("{}://{}", app.url.scheme(), host_header(&app.url));
        let mut sender = match self.pool.checkout(&pool_key).await {
            Some(sender) => sender,
            None => self.open_upstream(app).await?.0,
        };
        let uri: hyper::Uri = path_and_query_text
            .parse()
            .map_err(|err: hyper::http::uri::InvalidUri| HttpError::new(500, err.to_string()))?;
        let mut builder = Request::builder().method(method.clone()).uri(uri);
        *builder.headers_mut().unwrap() = headers;
        let body: OutBody = req
            .into_body()
            .map_err(|err| Box::new(err) as BoxErr)
            .boxed_unsync();
        let request = builder
            .body(body)
            .map_err(|err| HttpError::new(500, err.to_string()))?;
        let response = sender.send_request(request).await.map_err(|err| {
            HttpError::new(502, format!("{} is unreachable: {}", app.name, err))
        })?;
        let status = response.status().as_u16();
        let encoding = response
            .headers()
            .get("content-encoding")
            .and_then(|value| value.to_str().ok())
            .map(|text| text.to_string());
        let inject = should_inject(
            &method,
            status,
            sec_fetch_dest.as_deref(),
            response.headers(),
        );
        let app_id = session
            .app_id
            .clone()
            .unwrap_or_else(|| app.id.clone());
        let mut out: Vec<(String, String)> = Vec::new();
        let mut raw_cookies: Vec<String> = Vec::new();
        for (name, value) in response.headers() {
            let key = name.as_str();
            if is_hop_by_hop(key) {
                continue;
            }
            let text = String::from_utf8_lossy(value.as_bytes()).into_owned();
            if key == "set-cookie" {
                raw_cookies.push(text);
            } else if key == "location" {
                out.push((key.to_string(), rewrite_location(&text, app)));
            } else {
                out.push((key.to_string(), text));
            }
        }
        let now = now_ms();
        for raw in &raw_cookies {
            let cookie: Cookie = parse_set_cookie(raw, &request_path, now);
            if cookie.expires.map(|expires| expires <= now).unwrap_or(false) {
                self.db
                    .delete_cookie(session.user_id, &app_id, &cookie.name, &cookie.path)?;
            } else {
                self.db.upsert_cookie(session.user_id, &app_id, &cookie)?;
            }
            out.push((
                "set-cookie".to_string(),
                serialize_set_cookie(&cookie, conn.tls, now),
            ));
        }
        if !inject {
            let body = PooledBody {
                inner: response.into_body(),
                sender: Some(sender),
                key: pool_key,
                pool: self.pool.clone(),
            };
            return Ok(build_response(status, out, body.boxed_unsync()));
        }
        let raw = response
            .into_body()
            .collect()
            .await
            .map_err(|err| HttpError::new(502, err.to_string()))?
            .to_bytes();
        self.pool.put(pool_key, sender);
        let decoded = match encoding.as_deref() {
            Some(enc) => decode(enc, &raw)?,
            None => raw.to_vec(),
        };
        let body = inject_manifest(inject_fab(decoded, &fab_tag(session)));
        out.retain(|(name, _)| name != "content-encoding" && name != "content-length");
        out.push(("content-length".to_string(), body.len().to_string()));
        Ok(build_response(status, out, full_body(body)))
    }

    pub async fn upgrade(
        &self,
        mut req: Request<Incoming>,
        conn: &ConnInfo,
        session: &Session,
        app: &App,
    ) -> AppResult<Response<ResBody>> {
        let path_and_query_text = req
            .uri()
            .path_and_query()
            .map(|pq| pq.as_str().to_string())
            .unwrap_or_else(|| "/".to_string());
        let request_path = req.uri().path().to_string();
        let mut headers = upstream_headers(&req, app, conn);
        headers.insert("connection", HeaderValue::from_static("Upgrade"));
        if let Some(upgrade) = req.headers().get("upgrade").cloned() {
            headers.insert("upgrade", upgrade);
        }
        let app_id = session.app_id.clone().unwrap_or_else(|| app.id.clone());
        let (mut sender,) = self.open_upstream(app).await?;
        let uri: hyper::Uri = path_and_query_text
            .parse()
            .map_err(|err: hyper::http::uri::InvalidUri| HttpError::new(500, err.to_string()))?;
        let mut builder = Request::builder().method(req.method().clone()).uri(uri);
        *builder.headers_mut().unwrap() = headers;
        let request = builder
            .body(empty_body())
            .map_err(|err| HttpError::new(500, err.to_string()))?;
        let mut response = sender.send_request(request).await.map_err(|err| {
            HttpError::new(502, format!("{} is unreachable: {}", app.name, err))
        })?;
        if response.status().as_u16() != 101 {
            return Ok(build_response(
                response.status().as_u16(),
                vec![],
                empty_body(),
            ));
        }
        let mut out: Vec<(String, String)> = Vec::new();
        let mut raw_cookies: Vec<String> = Vec::new();
        for (name, value) in response.headers() {
            let key = name.as_str();
            if key == "content-length" {
                continue;
            }
            let text = String::from_utf8_lossy(value.as_bytes()).into_owned();
            if key == "set-cookie" {
                raw_cookies.push(text);
            } else {
                out.push((key.to_string(), text));
            }
        }
        let now = now_ms();
        for raw in &raw_cookies {
            let cookie = parse_set_cookie(raw, &request_path, now);
            if cookie.expires.map(|expires| expires <= now).unwrap_or(false) {
                self.db
                    .delete_cookie(session.user_id, &app_id, &cookie.name, &cookie.path)?;
            } else {
                self.db.upsert_cookie(session.user_id, &app_id, &cookie)?;
            }
            out.push((
                "set-cookie".to_string(),
                serialize_set_cookie(&cookie, conn.tls, now),
            ));
        }
        tokio::spawn(async move {
            let (upstream, client) = tokio::join!(
                hyper::upgrade::on(&mut response),
                hyper::upgrade::on(&mut req)
            );
            if let (Ok(upstream), Ok(client)) = (upstream, client) {
                let mut a = TokioIo::new(upstream);
                let mut b = TokioIo::new(client);
                let _ = tokio::io::copy_bidirectional(&mut a, &mut b).await;
            }
        });
        Ok(build_response(101, out, empty_body()))
    }
}

async fn probe_inner(url: &Url) -> Result<(), String> {
    let io = connect_upstream(url).await?;
    let (mut sender, conn) = hyper::client::conn::http1::handshake(TokioIo::new(io))
        .await
        .map_err(|err| err.to_string())?;
    tokio::spawn(async move {
        let _ = conn.await;
    });
    let uri: hyper::Uri = path_and_query(url)
        .parse()
        .map_err(|err: hyper::http::uri::InvalidUri| err.to_string())?;
    let request = Request::builder()
        .method(Method::HEAD)
        .uri(uri)
        .header(HOST, host_header(url))
        .body(Empty::<Bytes>::new())
        .map_err(|err| err.to_string())?;
    let _response = sender.send_request(request).await.map_err(|err| err.to_string())?;
    Ok(())
}

pub async fn probe_head(url: &Url) -> bool {
    probe_inner(url).await.is_ok()
}

#[allow(dead_code)]
pub fn expire_cookie_helper(name: &str, path: &str) -> String {
    expire_cookie(name, path)
}

#[allow(dead_code)]
pub fn parse_cookie_header_helper(header: Option<&str>) -> Vec<(String, String)> {
    parse_cookie_header(header)
}
