use bytes::Bytes;
use http_body_util::combinators::UnsyncBoxBody;
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper::header::{HeaderName, HeaderValue};
use hyper::{Response, StatusCode};
use serde_json::Value;
use std::error::Error as StdError;

pub type BoxErr = Box<dyn StdError + Send + Sync>;
pub type ResBody = UnsyncBoxBody<Bytes, BoxErr>;

#[derive(Debug)]
pub struct HttpError {
    pub status: u16,
    pub message: String,
}

impl HttpError {
    pub fn new(status: u16, message: impl Into<String>) -> Self {
        Self { status, message: message.into() }
    }
}

impl std::fmt::Display for HttpError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl StdError for HttpError {}

impl From<anyhow::Error> for HttpError {
    fn from(err: anyhow::Error) -> Self {
        HttpError::new(500, err.to_string())
    }
}

pub type AppResult<T> = Result<T, HttpError>;

pub fn full_body(bytes: impl Into<Bytes>) -> ResBody {
    Full::new(bytes.into()).map_err(|never| match never {}).boxed_unsync()
}

pub fn stream_body(body: Incoming) -> ResBody {
    body.map_err(|err| Box::new(err) as BoxErr).boxed_unsync()
}

pub fn empty_body() -> ResBody {
    full_body(Bytes::new())
}

pub fn js_string(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(text)) => text.clone(),
        Some(Value::Bool(flag)) => flag.to_string(),
        Some(Value::Number(number)) => {
            if let Some(int) = number.as_i64() {
                int.to_string()
            } else if let Some(float) = number.as_f64() {
                if float.fract() == 0.0 && float.is_finite() && float.abs() < 1e15 {
                    format!("{}", float as i64)
                } else {
                    float.to_string()
                }
            } else {
                number.to_string()
            }
        }
        Some(other) => other.to_string(),
    }
}

pub fn build_response(
    status: u16,
    headers: Vec<(String, String)>,
    body: ResBody,
) -> Response<ResBody> {
    let mut response = Response::new(body);
    *response.status_mut() =
        StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    for (name, value) in headers {
        if let (Ok(name), Ok(value)) = (
            HeaderName::from_bytes(name.as_bytes()),
            HeaderValue::from_bytes(value.as_bytes()),
        ) {
            response.headers_mut().append(name, value);
        }
    }
    response
}

pub fn json_response(
    status: u16,
    value: &Value,
    extra: Vec<(String, String)>,
) -> Response<ResBody> {
    let body = serde_json::to_vec(value).unwrap_or_else(|_| b"null".to_vec());
    let mut headers = extra;
    headers.push(("content-type".into(), "application/json; charset=utf-8".into()));
    headers.push(("content-length".into(), body.len().to_string()));
    headers.push(("cache-control".into(), "no-store".into()));
    build_response(status, headers, full_body(body))
}

pub fn empty_response(extra: Vec<(String, String)>) -> Response<ResBody> {
    let mut headers = extra;
    headers.push(("cache-control".into(), "no-store".into()));
    build_response(204, headers, empty_body())
}

pub fn redirect_response(location: &str) -> Response<ResBody> {
    build_response(
        302,
        vec![
            ("location".into(), location.into()),
            ("cache-control".into(), "no-store".into()),
        ],
        empty_body(),
    )
}

pub fn file_response(body: Vec<u8>, content_type: &str) -> Response<ResBody> {
    build_response(
        200,
        vec![
            ("content-type".into(), content_type.into()),
            ("content-length".into(), body.len().to_string()),
            ("cache-control".into(), "no-cache".into()),
        ],
        full_body(body),
    )
}

pub async fn read_body(body: Incoming, limit: usize) -> AppResult<Bytes> {
    let mut body = body;
    let mut out = Vec::new();
    while let Some(frame) = body.frame().await {
        let frame = frame.map_err(|err| HttpError::new(400, err.to_string()))?;
        if let Ok(data) = frame.into_data() {
            if out.len() + data.len() > limit {
                return Err(HttpError::new(
                    413,
                    format!("Body is larger than {} bytes", limit),
                ));
            }
            out.extend_from_slice(&data);
        }
    }
    Ok(Bytes::from(out))
}

pub async fn read_json(body: Incoming) -> AppResult<Value> {
    let bytes = read_body(body, 64 * 1024).await?;
    serde_json::from_slice(&bytes)
        .map_err(|_| HttpError::new(400, "Body must be JSON"))
}

pub fn body_object(value: &Value) -> Option<&serde_json::Map<String, Value>> {
    value.as_object()
}
