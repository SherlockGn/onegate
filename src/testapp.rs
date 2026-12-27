use crate::assets::testapp_file;
use crate::cookies::parse_cookie_header;
use crate::http_util::{
    empty_response, file_response, js_string, json_response, read_json, AppResult, HttpError,
    ResBody,
};
use hyper::body::Incoming;
use hyper::{Request, Response};
use serde_json::{json, Value};
use std::convert::Infallible;
use tokio::net::TcpListener;
use url::Url;

const TEST_APP_NAME_HEADER: &str = "x-onegate-app-name";
const ONE_YEAR_SECONDS: i64 = 365 * 24 * 60 * 60;

fn escape_html(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            other => out.push(other),
        }
    }
    out
}

fn valid_cookie_name(name: &str) -> bool {
    !name.is_empty()
        && name.bytes().all(|b| {
            b.is_ascii_alphanumeric()
                || matches!(
                    b,
                    b'!' | b'#' | b'$' | b'%' | b'&' | b'\'' | b'*' | b'+' | b'-' | b'.' | b'^'
                        | b'_' | b'`' | b'|' | b'~'
                )
        })
}

fn valid_cookie_value(value: &str) -> bool {
    value
        .bytes()
        .all(|b| b == 0x21 || (0x23..=0x2B).contains(&b) || (0x2D..=0x3A).contains(&b) || (0x3C..=0x5B).contains(&b) || (0x5D..=0x7E).contains(&b))
}

fn app_name_of(req: &Request<Incoming>) -> String {
    let Some(header) = req.headers().get(TEST_APP_NAME_HEADER) else {
        return "Test App".to_string();
    };
    let raw = header.to_str().unwrap_or("");
    percent_encoding::percent_decode_str(raw)
        .decode_utf8()
        .map(|text| text.into_owned())
        .unwrap_or_else(|_| raw.to_string())
}

fn send_test_file(pathname: &str, app_name: &str) -> AppResult<Response<ResBody>> {
    let (file, content_type) = match pathname {
        "/" => ("index.html", "text/html; charset=utf-8"),
        "/testapp.js" => ("testapp.js", "text/javascript; charset=utf-8"),
        "/testapp.css" => ("testapp.css", "text/css; charset=utf-8"),
        _ => return Err(HttpError::new(404, "Not found")),
    };
    let mut body = testapp_file(file).ok_or_else(|| HttpError::new(404, "Not found"))?;
    if file == "index.html" {
        let text = String::from_utf8_lossy(&body).replace("{{name}}", &escape_html(app_name));
        body = text.into_bytes();
    }
    Ok(file_response(body, content_type))
}

async fn route(req: Request<Incoming>) -> AppResult<Response<ResBody>> {
    let method = req.method().as_str().to_string();
    let pathname = req.uri().path().to_string();
    if method == "GET" && (pathname == "/" || pathname == "/testapp.js" || pathname == "/testapp.css") {
        let name = app_name_of(&req);
        return send_test_file(&pathname, &name);
    }
    if method == "GET" && pathname.ends_with("/cookies.json") {
        let header = req.headers().get("cookie").and_then(|v| v.to_str().ok());
        let list: Vec<Value> = parse_cookie_header(header)
            .into_iter()
            .map(|(name, value)| json!({ "name": name, "value": value }))
            .collect();
        return Ok(json_response(200, &Value::Array(list), vec![]));
    }
    if method == "POST" && pathname == "/api/cookies" {
        let value = read_json(req.into_body()).await?;
        let name = js_string(value.get("name"));
        let cookie_value = js_string(value.get("value"));
        let cookie_path = js_string(value.get("path"));
        if !valid_cookie_name(&name) {
            return Err(HttpError::new(400, "Invalid cookie name"));
        }
        if !valid_cookie_value(&cookie_value) {
            return Err(HttpError::new(400, "Invalid cookie value"));
        }
        if !cookie_path.starts_with('/') {
            return Err(HttpError::new(400, "Cookie path must start with /"));
        }
        let cookie = format!(
            "{}={}; Path={}; Max-Age={}; HttpOnly; SameSite=Lax",
            name, cookie_value, cookie_path, ONE_YEAR_SECONDS
        );
        return Ok(empty_response(vec![("set-cookie".into(), cookie)]));
    }
    Err(HttpError::new(404, "Not found"))
}

async fn handle(req: Request<Incoming>) -> Result<Response<ResBody>, Infallible> {
    Ok(match route(req).await {
        Ok(response) => response,
        Err(err) => json_response(err.status, &json!({ "error": err.message }), vec![]),
    })
}

async fn connection(stream: tokio::net::TcpStream) {
    let service = hyper::service::service_fn(handle);
    let builder = hyper_util::server::conn::auto::Builder::new(hyper_util::rt::TokioExecutor::new());
    let conn = builder.serve_connection(hyper_util::rt::TokioIo::new(stream), service);
    let _ = conn.await;
}

pub async fn start_test_app() -> std::io::Result<(Url, tokio::task::JoinHandle<()>)> {
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let port = listener.local_addr()?.port();
    let handle = tokio::spawn(async move {
        loop {
            match listener.accept().await {
                Ok((stream, _)) => {
                    let _ = stream.set_nodelay(true);
                    tokio::spawn(connection(stream));
                }
                Err(_) => break,
            }
        }
    });
    let url = Url::parse(&format!("http://127.0.0.1:{}", port)).expect("test app url");
    Ok((url, handle))
}
