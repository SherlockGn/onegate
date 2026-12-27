use crate::apps::Apps;
use crate::assets::{mime_for, ui_file, ui_static_assets};
use crate::auth::{hash_password, new_token, verify_password};
use crate::cookies::{
    expire_cookie, parse_cookie_header, serialize_set_cookie, session_cookie, Cookie, SESSION_COOKIE,
};
use crate::db::{now_ms, Db, Session, User};
use crate::http_util::{
    build_response, empty_response, file_response, full_body, js_string, json_response, read_body,
    read_json, redirect_response, AppResult, HttpError, ResBody,
};
use crate::network::network_info;
use crate::proxy::ConnInfo;
use hyper::body::Incoming;
use hyper::Request;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};
use url::form_urlencoded;

const RESUME_TTL_MS: u64 = 60 * 1000;
const ACTIVITY_PER_PAGE: i64 = 20;
const FAB_EDGES: [&str; 4] = ["left", "right", "top", "bottom"];

#[derive(Clone, Debug, Default)]
pub struct RuntimeState {
    pub http_port: Option<u16>,
    pub https_port: Option<u16>,
    pub certificate: Option<crate::cert::CertInfo>,
}

pub type RuntimeHandle = Arc<RwLock<RuntimeState>>;

struct ResumeEntry {
    session_id: String,
    expires: Instant,
}

pub struct Gateway {
    db: Arc<Db>,
    apps: Apps,
    runtime: RuntimeHandle,
    max_snapshot_bytes: usize,
    https_only: bool,
    assets: HashSet<String>,
    resume_tokens: Mutex<HashMap<String, ResumeEntry>>,
}

fn require_session<'a>(session: &'a Option<Session>) -> AppResult<&'a Session> {
    session
        .as_ref()
        .ok_or_else(|| HttpError::new(401, "Not logged in"))
}

fn is_snapshot_id(text: &str) -> bool {
    !text.is_empty()
        && text
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

fn is_digits(text: &str) -> bool {
    !text.is_empty() && text.bytes().all(|b| b.is_ascii_digit())
}

fn js_parse_int(text: &str) -> Option<i64> {
    let trimmed = text.trim_start();
    let mut chars = trimmed.chars().peekable();
    let mut sign: i64 = 1;
    match chars.peek() {
        Some('-') => {
            sign = -1;
            chars.next();
        }
        Some('+') => {
            chars.next();
        }
        _ => {}
    }
    let mut digits = String::new();
    while let Some(ch) = chars.peek() {
        if ch.is_ascii_digit() {
            digits.push(*ch);
            chars.next();
        } else {
            break;
        }
    }
    if digits.is_empty() {
        return None;
    }
    match digits.parse::<i64>() {
        Ok(value) => Some(sign.saturating_mul(value)),
        Err(_) => Some(if sign < 0 { i64::MIN } else { i64::MAX }),
    }
}

impl Gateway {
    pub fn new(
        config: &crate::config::Config,
        db: Arc<Db>,
        apps: Apps,
        runtime: RuntimeHandle,
    ) -> Gateway {
        Gateway {
            db,
            apps,
            runtime,
            max_snapshot_bytes: config.max_snapshot_bytes,
            https_only: config.https.enabled && !config.http.enabled,
            assets: ui_static_assets(),
            resume_tokens: Mutex::new(HashMap::new()),
        }
    }

    fn send_file(&self, file: &str) -> AppResult<hyper::Response<ResBody>> {
        let body = ui_file(file).ok_or_else(|| HttpError::new(404, "Not found"))?;
        Ok(file_response(
            body,
            mime_for(file).unwrap_or("application/octet-stream"),
        ))
    }

    fn record(
        &self,
        conn: &ConnInfo,
        user_name: &str,
        action: &str,
        detail: Option<&str>,
    ) -> AppResult<()> {
        self.db
            .add_activity(Some(user_name), action, detail, Some(&conn.remote_ip))?;
        Ok(())
    }

    fn issue_resume_token(&self, session_id: &str) -> String {
        let now = Instant::now();
        let mut tokens = self.resume_tokens.lock().unwrap();
        tokens.retain(|_, entry| entry.expires > now);
        let token = new_token();
        tokens.insert(
            token.clone(),
            ResumeEntry {
                session_id: session_id.to_string(),
                expires: now + Duration::from_millis(RESUME_TTL_MS),
            },
        );
        token
    }

    fn existing_user(&self, id: i64) -> AppResult<User> {
        self.db
            .user_by_id(id)?
            .ok_or_else(|| HttpError::new(404, "Unknown user"))
    }

    fn clean_password(value: Option<&Value>) -> AppResult<String> {
        let text = js_string(value);
        if text.is_empty() {
            return Err(HttpError::new(400, "Password must not be empty"));
        }
        Ok(text)
    }

    pub async fn handle(
        &self,
        req: Request<Incoming>,
        conn: &ConnInfo,
        session: Option<Session>,
        user_agent: Option<&str>,
        cookie: Option<&str>,
    ) -> AppResult<hyper::Response<ResBody>> {
        let method = req.method().as_str().to_string();
        let path = req.uri().path().to_string();
        let query = req.uri().query().map(|text| text.to_string());

        if path == "/__gw" {
            return Ok(redirect_response("/__gw/"));
        }
        if path == "/" || path == "/__gw/" {
            if session.is_none() {
                return Ok(redirect_response("/__gw/login"));
            }
            return self.send_file("index.html");
        }
        if path == "/__gw/manage" || path == "/__gw/data" {
            if session.is_none() {
                return Ok(redirect_response("/__gw/login"));
            }
            let page = if path == "/__gw/manage" {
                "manage.html"
            } else {
                "data.html"
            };
            return self.send_file(page);
        }
        if path == "/__gw/login" {
            if session.is_some() {
                return Ok(redirect_response("/__gw/"));
            }
            return self.send_file("login.html");
        }

        match (method.as_str(), path.as_str()) {
            ("GET", "/__gw/api/session") => {
                let session = require_session(&session)?;
                return self.api_session(session);
            }
            ("GET", "/__gw/api/network") => {
                require_session(&session)?;
                return Ok(self.api_network(conn));
            }
            ("POST", "/__gw/api/session") => {
                return self.api_login(req, conn, user_agent).await;
            }
            ("DELETE", "/__gw/api/session") => {
                let session = require_session(&session)?.clone();
                return self.api_logout(&session, conn);
            }
            ("PUT", "/__gw/api/session/fab") => {
                let session = require_session(&session)?.clone();
                return self.api_fab(req, &session).await;
            }
            ("POST", "/__gw/api/session/resume") => {
                return self.api_resume(req).await;
            }
            ("PUT", "/__gw/api/session/app") => {
                let session = require_session(&session)?.clone();
                return self.api_open_app(req, conn, &session).await;
            }
            ("DELETE", "/__gw/api/session/app") => {
                let session = require_session(&session)?.clone();
                return Ok(self.api_close_app(conn, cookie, &session));
            }
            _ => {}
        }

        if let Some(rest) = path.strip_prefix("/__gw/api/snapshots/") {
            if let Some(app_id) = rest.strip_suffix("/cookies") {
                if method == "GET" && is_snapshot_id(app_id) {
                    let session = require_session(&session)?.clone();
                    return self.api_snapshot_cookies(&session, app_id);
                }
            }
        }
        if method == "GET" && path == "/__gw/api/apps/status" {
            require_session(&session)?;
            return self.api_apps_status().await;
        }
        if method == "GET" && path == "/__gw/api/sessions" {
            let session = require_session(&session)?.clone();
            return self.api_sessions(&session);
        }
        if let Some(handle) = path.strip_prefix("/__gw/api/sessions/") {
            if method == "DELETE" && is_digits(handle) {
                let session = require_session(&session)?.clone();
                return self.api_delete_session(handle.parse::<i64>().unwrap_or(0), &session, conn);
            }
        }
        if method == "GET" && path == "/__gw/api/activity" {
            let session = require_session(&session)?.clone();
            return self.api_activity(query.as_deref(), &session);
        }
        if method == "GET" && path == "/__gw/api/apps" {
            return self.api_apps_list();
        }
        if method == "POST" && path == "/__gw/api/apps" {
            let session = require_session(&session)?.clone();
            return self.api_app_add(req, &session, conn).await;
        }
        if let Some(id) = path.strip_prefix("/__gw/api/apps/") {
            if !id.is_empty() && !id.contains('/') && (method == "PUT" || method == "DELETE") {
                let session = require_session(&session)?.clone();
                if method == "PUT" {
                    return self.api_app_update(id.to_string(), req, &session, conn).await;
                }
                return self.api_app_delete(id.to_string(), &session, conn);
            }
        }
        if method == "GET" && path == "/__gw/api/users" {
            let session = require_session(&session)?.clone();
            return self.api_users_list(&session);
        }
        if method == "POST" && path == "/__gw/api/users" {
            let session = require_session(&session)?.clone();
            return self.api_user_add(req, &session, conn).await;
        }
        if let Some(id) = path.strip_prefix("/__gw/api/users/") {
            if is_digits(id) && (method == "PUT" || method == "DELETE") {
                let session = require_session(&session)?.clone();
                let id = id.parse::<i64>().unwrap_or(0);
                if method == "PUT" {
                    return self.api_user_password(id, req, &session, conn).await;
                }
                return self.api_user_delete(id, &session, conn);
            }
        }
        if let Some(app_id) = path.strip_prefix("/__gw/api/snapshots/") {
            if is_snapshot_id(app_id) {
                let session = require_session(&session)?.clone();
                return self
                    .api_snapshot(req, cookie, conn, &session, app_id, &method)
                    .await;
            }
        }
        if method == "GET" {
            if let Some(file) = path.strip_prefix("/__gw/") {
                if self.assets.contains(file) {
                    return self.send_file(file);
                }
            }
        }
        Err(HttpError::new(404, "Not found"))
    }

    fn api_session(&self, session: &Session) -> AppResult<hyper::Response<ResBody>> {
        let snapshots: HashMap<String, (i64, i64)> = self
            .db
            .snapshot_list(session.user_id)?
            .into_iter()
            .map(|info| (info.app_id, (info.size, info.updated_at)))
            .collect();
        let apps: Vec<Value> = self
            .apps
            .list()?
            .into_iter()
            .map(|app| {
                let snapshot = snapshots.get(&app.id);
                json!({
                    "id": app.id,
                    "name": app.name,
                    "startPath": app.start_path,
                    "snapshotSize": snapshot.map(|(size, _)| *size).unwrap_or(0),
                    "lastUsed": snapshot.map(|(_, updated_at)| *updated_at)
                })
            })
            .collect();
        Ok(json_response(
            200,
            &json!({
                "user": session.user_name,
                "appId": session.app_id,
                "apps": apps
            }),
            vec![],
        ))
    }

    fn api_network(&self, conn: &ConnInfo) -> hyper::Response<ResBody> {
        let runtime = self.runtime.read().unwrap();
        let info = network_info(
            conn.local_ip,
            conn.tls,
            runtime.http_port,
            runtime.https_port,
            runtime.certificate.as_ref(),
        );
        json_response(200, &info, vec![])
    }

    async fn api_login(
        &self,
        req: Request<Incoming>,
        conn: &ConnInfo,
        user_agent: Option<&str>,
    ) -> AppResult<hyper::Response<ResBody>> {
        let value = read_json(req.into_body()).await?;
        let name = js_string(value.get("name"));
        let password = js_string(value.get("password"));
        let user = self.db.user_by_name(&name)?;
        let ok = match &user {
            Some(user) => verify_password(&password, &user.password_hash),
            None => false,
        };
        if !ok {
            self.record(conn, &name, "Login failed", None)?;
            return Err(HttpError::new(401, "Wrong user name or password"));
        }
        let user = user.unwrap();
        let id = new_token();
        self.db.insert_session(&id, user.id, user_agent)?;
        self.record(conn, &user.name, "Logged in", None)?;
        Ok(empty_response(vec![(
            "set-cookie".to_string(),
            session_cookie(&id, self.https_only),
        )]))
    }

    fn api_logout(
        &self,
        session: &Session,
        conn: &ConnInfo,
    ) -> AppResult<hyper::Response<ResBody>> {
        if session.app_id.is_some() {
            return Err(HttpError::new(409, "Back up the current app before logging out"));
        }
        self.db.delete_session(&session.id)?;
        self.record(conn, &session.user_name, "Logged out", None)?;
        Ok(empty_response(vec![(
            "set-cookie".to_string(),
            expire_cookie(SESSION_COOKIE, "/"),
        )]))
    }

    async fn api_fab(
        &self,
        req: Request<Incoming>,
        session: &Session,
    ) -> AppResult<hyper::Response<ResBody>> {
        let value = read_json(req.into_body()).await?;
        let edge = value.get("edge").and_then(|v| v.as_str()).map(|s| s.to_string());
        let ratio = value.get("ratio").and_then(|v| v.as_f64());
        let valid = match (&edge, ratio) {
            (Some(edge), Some(ratio)) => {
                FAB_EDGES.contains(&edge.as_str()) && (0.0..=1.0).contains(&ratio)
            }
            _ => false,
        };
        if !valid {
            return Err(HttpError::new(400, "Invalid button position"));
        }
        self.db
            .set_fab_position(&session.id, edge.as_deref().unwrap(), ratio.unwrap())?;
        Ok(empty_response(vec![]))
    }

    async fn api_resume(&self, req: Request<Incoming>) -> AppResult<hyper::Response<ResBody>> {
        let value = read_json(req.into_body()).await?;
        let token = js_string(value.get("resumeToken"));
        let entry = self.resume_tokens.lock().unwrap().remove(&token);
        let Some(entry) = entry else {
            return Err(HttpError::new(401, "Resume token is invalid or expired"));
        };
        if entry.expires <= Instant::now() || self.db.session_by_id(&entry.session_id)?.is_none() {
            return Err(HttpError::new(401, "Resume token is invalid or expired"));
        }
        Ok(empty_response(vec![(
            "set-cookie".to_string(),
            session_cookie(&entry.session_id, self.https_only),
        )]))
    }

    async fn api_open_app(
        &self,
        req: Request<Incoming>,
        conn: &ConnInfo,
        session: &Session,
    ) -> AppResult<hyper::Response<ResBody>> {
        let value = read_json(req.into_body()).await?;
        let app_id = js_string(value.get("appId"));
        let app = self.apps.existing(&app_id)?;
        let now = now_ms();
        let headers: Vec<(String, String)> = self
            .db
            .list_cookies(session.user_id, &app.id)?
            .into_iter()
            .map(|cookie| {
                (
                    "set-cookie".to_string(),
                    serialize_set_cookie(&cookie.to_cookie(), conn.tls, now),
                )
            })
            .collect();
        self.db.set_session_app(&session.id, Some(&app.id))?;
        self.record(conn, &session.user_name, "Opened app", Some(&app.name))?;
        Ok(empty_response(headers))
    }

    fn api_close_app(
        &self,
        conn: &ConnInfo,
        cookie_header: Option<&str>,
        session: &Session,
    ) -> hyper::Response<ResBody> {
        let mut expiring: Vec<(String, String)> = Vec::new();
        fn set_expiring(list: &mut Vec<(String, String)>, key: String, value: String) {
            if let Some(item) = list.iter_mut().find(|(existing, _)| *existing == key) {
                item.1 = value;
            } else {
                list.push((key, value));
            }
        }
        if let Some(app_id) = &session.app_id {
            if let Ok(cookies) = self.db.list_cookies(session.user_id, app_id) {
                for cookie in cookies {
                    set_expiring(
                        &mut expiring,
                        format!("{};{}", cookie.name, cookie.path),
                        expire_cookie(&cookie.name, &cookie.path),
                    );
                }
            }
        }
        for (name, _) in parse_cookie_header(cookie_header) {
            if name != SESSION_COOKIE {
                set_expiring(
                    &mut expiring,
                    format!("{};/", name),
                    expire_cookie(&name, "/"),
                );
            }
        }
        let _ = self.db.set_session_app(&session.id, None);
        let token = self.issue_resume_token(&session.id);
        let mut headers: Vec<(String, String)> = expiring
            .into_iter()
            .map(|(_, value)| ("set-cookie".to_string(), value))
            .collect();
        headers.push(("clear-site-data".to_string(), "\"cookies\"".to_string()));
        let _ = conn;
        json_response(200, &json!({ "resumeToken": token }), headers)
    }

    fn api_snapshot_cookies(
        &self,
        session: &Session,
        app_id: &str,
    ) -> AppResult<hyper::Response<ResBody>> {
        let app = self.apps.existing(app_id)?;
        let list: Vec<Value> = self
            .db
            .list_cookies(session.user_id, &app.id)?
            .into_iter()
            .map(|cookie| {
                json!({
                    "name": cookie.name,
                    "value": cookie.value,
                    "path": cookie.path,
                    "expires": cookie.expires,
                    "httpOnly": cookie.http_only,
                    "secure": cookie.secure,
                    "sameSite": cookie.same_site
                })
            })
            .collect();
        Ok(json_response(200, &Value::Array(list), vec![]))
    }

    async fn api_apps_status(&self) -> AppResult<hyper::Response<ResBody>> {
        let list = self.apps.status_list().await?;
        Ok(json_response(200, &Value::Array(list), vec![]))
    }

    fn api_sessions(&self, session: &Session) -> AppResult<hyper::Response<ResBody>> {
        let mut list = Vec::new();
        for row in self.db.list_sessions()? {
            let app_name: Option<String> = match &row.app_id {
                Some(app_id) => self.apps.get(app_id)?.map(|app| app.name),
                None => None,
            };
            list.push(json!({
                "handle": row.handle,
                "user": row.user_name,
                "userAgent": row.user_agent,
                "createdAt": row.created_at,
                "lastSeen": row.last_seen,
                "app": app_name,
                "current": row.handle == session.handle
            }));
        }
        Ok(json_response(200, &Value::Array(list), vec![]))
    }

    fn api_delete_session(
        &self,
        handle: i64,
        session: &Session,
        conn: &ConnInfo,
    ) -> AppResult<hyper::Response<ResBody>> {
        let target = self
            .db
            .session_by_handle(handle)?
            .ok_or_else(|| HttpError::new(404, "Unknown session"))?;
        if target.id == session.id {
            return Err(HttpError::new(409, "Use Log out to end your own session"));
        }
        self.db.delete_session(&target.id)?;
        self.record(
            conn,
            &session.user_name,
            "Signed out a session",
            Some(&format!("of {}", target.user_name)),
        )?;
        Ok(empty_response(vec![]))
    }

    fn api_activity(
        &self,
        query: Option<&str>,
        _session: &Session,
    ) -> AppResult<hyper::Response<ResBody>> {
        let pairs: Vec<(String, String)> = form_urlencoded::parse(query.unwrap_or("").as_bytes())
            .map(|(key, value)| (key.into_owned(), value.into_owned()))
            .collect();
        let activity_type: Option<String> = pairs
            .iter()
            .find(|(key, _)| key == "type")
            .map(|(_, value)| value.trim().to_string())
            .filter(|value| !value.is_empty());
        let page_value = pairs
            .iter()
            .find(|(key, _)| key == "page")
            .map(|(_, value)| value.clone());
        let asked = page_value
            .as_deref()
            .and_then(js_parse_int)
            .unwrap_or(1);
        let total = self.db.count_activity(activity_type.as_deref())?;
        let pages = ((total + ACTIVITY_PER_PAGE - 1) / ACTIVITY_PER_PAGE).max(1);
        let page = asked.max(1).min(pages);
        let items: Vec<Value> = self
            .db
            .list_activity(
                ACTIVITY_PER_PAGE,
                (page - 1) * ACTIVITY_PER_PAGE,
                activity_type.as_deref(),
            )?
            .into_iter()
            .map(|row| {
                json!({
                    "at": row.at,
                    "user": row.user_name,
                    "action": row.action,
                    "detail": row.detail,
                    "ip": row.ip
                })
            })
            .collect();
        let types = self.db.list_activity_types()?;
        Ok(json_response(
            200,
            &json!({
                "items": items,
                "total": total,
                "page": page,
                "pages": pages,
                "perPage": ACTIVITY_PER_PAGE,
                "types": types
            }),
            vec![],
        ))
    }

    fn api_apps_list(&self) -> AppResult<hyper::Response<ResBody>> {
        let list: Vec<Value> = self
            .apps
            .list()?
            .into_iter()
            .map(|app| json!({ "id": app.id, "name": app.name, "target": app.target }))
            .collect();
        Ok(json_response(200, &Value::Array(list), vec![]))
    }

    async fn api_app_add(
        &self,
        req: Request<Incoming>,
        session: &Session,
        conn: &ConnInfo,
    ) -> AppResult<hyper::Response<ResBody>> {
        let value = read_json(req.into_body()).await?;
        let id = self.apps.add(&value)?;
        let name = self.apps.get(&id)?.map(|app| app.name).unwrap_or_default();
        self.record(conn, &session.user_name, "Added app", Some(&name))?;
        Ok(json_response(201, &json!({ "id": id }), vec![]))
    }

    async fn api_app_update(
        &self,
        id: String,
        req: Request<Incoming>,
        session: &Session,
        conn: &ConnInfo,
    ) -> AppResult<hyper::Response<ResBody>> {
        let value = read_json(req.into_body()).await?;
        self.apps.update(&id, &value)?;
        let name = self.apps.get(&id)?.map(|app| app.name).unwrap_or_default();
        self.record(conn, &session.user_name, "Changed app", Some(&name))?;
        Ok(empty_response(vec![]))
    }

    fn api_app_delete(
        &self,
        id: String,
        session: &Session,
        conn: &ConnInfo,
    ) -> AppResult<hyper::Response<ResBody>> {
        let name = self.apps.existing(&id)?.name;
        self.apps.remove(&id)?;
        self.record(conn, &session.user_name, "Deleted app", Some(&name))?;
        Ok(empty_response(vec![]))
    }

    fn api_users_list(&self, session: &Session) -> AppResult<hyper::Response<ResBody>> {
        let list: Vec<Value> = self
            .db
            .list_users()?
            .into_iter()
            .map(|user| {
                json!({
                    "id": user.id,
                    "name": user.name,
                    "createdAt": user.created_at,
                    "self": user.id == session.user_id
                })
            })
            .collect();
        Ok(json_response(200, &Value::Array(list), vec![]))
    }

    async fn api_user_add(
        &self,
        req: Request<Incoming>,
        session: &Session,
        conn: &ConnInfo,
    ) -> AppResult<hyper::Response<ResBody>> {
        let value = read_json(req.into_body()).await?;
        let user_name = js_string(value.get("name")).trim().to_string();
        if user_name.is_empty() {
            return Err(HttpError::new(400, "Name must not be empty"));
        }
        if self.db.user_by_name(&user_name)?.is_some() {
            return Err(HttpError::new(
                409,
                format!("User \"{}\" already exists", user_name),
            ));
        }
        let password = Self::clean_password(value.get("password"))?;
        let hash = hash_password(&password);
        self.db.insert_user(&user_name, &hash)?;
        self.record(conn, &session.user_name, "Added user", Some(&user_name))?;
        Ok(empty_response(vec![]))
    }

    async fn api_user_password(
        &self,
        id: i64,
        req: Request<Incoming>,
        session: &Session,
        conn: &ConnInfo,
    ) -> AppResult<hyper::Response<ResBody>> {
        let user = self.existing_user(id)?;
        let value = read_json(req.into_body()).await?;
        let password = Self::clean_password(value.get("password"))?;
        let hash = hash_password(&password);
        self.db.update_password(user.id, &hash)?;
        self.record(
            conn,
            &session.user_name,
            "Changed password",
            Some(&format!("of {}", user.name)),
        )?;
        Ok(empty_response(vec![]))
    }

    fn api_user_delete(
        &self,
        id: i64,
        session: &Session,
        conn: &ConnInfo,
    ) -> AppResult<hyper::Response<ResBody>> {
        let user = self.existing_user(id)?;
        if user.id == session.user_id {
            return Err(HttpError::new(409, "You cannot delete your own account"));
        }
        self.db.delete_user(user.id)?;
        self.record(conn, &session.user_name, "Deleted user", Some(&user.name))?;
        Ok(empty_response(vec![]))
    }

    fn merge_cookie_header(&self, cookie_header: Option<&str>, session: &Session, app_id: &str) -> AppResult<()> {
        let mut sent: Vec<(String, String)> = Vec::new();
        for (name, value) in parse_cookie_header(cookie_header) {
            if name == SESSION_COOKIE {
                continue;
            }
            if let Some(item) = sent.iter_mut().find(|(existing, _)| *existing == name) {
                item.1 = value;
            } else {
                sent.push((name, value));
            }
        }
        let root_ledger: Vec<_> = self
            .db
            .list_cookies(session.user_id, app_id)?
            .into_iter()
            .filter(|cookie| cookie.path == "/")
            .collect();
        for cookie in root_ledger {
            if let Some(index) = sent.iter().position(|(name, _)| *name == cookie.name) {
                let value = sent[index].1.clone();
                self.db
                    .update_cookie_value(session.user_id, app_id, &cookie.name, "/", &value)?;
                sent.remove(index);
            } else {
                self.db
                    .delete_cookie(session.user_id, app_id, &cookie.name, "/")?;
            }
        }
        for (name, value) in sent {
            self.db.upsert_cookie(
                session.user_id,
                app_id,
                &Cookie {
                    name,
                    value,
                    path: "/".to_string(),
                    expires: None,
                    http_only: false,
                    secure: false,
                    same_site: None,
                },
            )?;
        }
        Ok(())
    }

    async fn api_snapshot(
        &self,
        req: Request<Incoming>,
        cookie_header: Option<&str>,
        conn: &ConnInfo,
        session: &Session,
        app_id: &str,
        method: &str,
    ) -> AppResult<hyper::Response<ResBody>> {
        let app = self.apps.existing(app_id)?;
        if method == "GET" {
            return match self.db.snapshot_for(session.user_id, &app.id)? {
                None => Ok(empty_response(vec![])),
                Some(data) => Ok(build_response(
                    200,
                    vec![
                        ("content-type".to_string(), "application/octet-stream".to_string()),
                        ("content-length".to_string(), data.len().to_string()),
                        ("cache-control".to_string(), "no-store".to_string()),
                    ],
                    full_body(data),
                )),
            };
        }
        if method == "PUT" {
            if session.app_id.as_deref() != Some(app.id.as_str()) {
                return Err(HttpError::new(
                    409,
                    format!("{} is not the app in this browser", app.name),
                ));
            }
            let data = read_body(req.into_body(), self.max_snapshot_bytes).await?;
            self.db.upsert_snapshot(session.user_id, &app.id, &data)?;
            self.merge_cookie_header(cookie_header, session, &app.id)?;
            return Ok(empty_response(vec![]));
        }
        if method == "DELETE" {
            if session.app_id.as_deref() == Some(app.id.as_str()) {
                return Err(HttpError::new(
                    409,
                    format!("{} is open in this browser", app.name),
                ));
            }
            self.db.reset_app_state(session.user_id, &app.id)?;
            self.record(conn, &session.user_name, "Reset app", Some(&app.name))?;
            return Ok(empty_response(vec![]));
        }
        Err(HttpError::new(405, "Method not allowed"))
    }
}
