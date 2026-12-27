mod apps;
mod assets;
mod auth;
mod cert;
mod client;
mod config;
mod cookies;
mod db;
mod gateway;
mod http_util;
mod network;
mod proxy;
mod testapp;

use crate::apps::Apps;
use crate::cert::CertManager;
use crate::client::AsyncStream;
use crate::config::Config;
use crate::db::{now_ms, Db, Session};
use crate::gateway::{Gateway, RuntimeHandle, RuntimeState};
use crate::http_util::{empty_response, json_response, redirect_response, AppResult, HttpError, ResBody};
use crate::proxy::{ConnInfo, Proxy};
use hyper::body::Incoming;
use hyper::Request;
use serde_json::json;
use std::convert::Infallible;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;
use tokio::net::TcpListener;

const LAST_SEEN_INTERVAL_MS: i64 = 60_000;

struct Shared {
    config: Arc<Config>,
    db: Arc<Db>,
    apps: Apps,
    gateway: Gateway,
    proxy: Proxy,
    runtime: RuntimeHandle,
    cert_manager: Arc<CertManager>,
}

fn load_session(shared: &Shared, req: &Request<Incoming>) -> Option<Session> {
    let cookie = req.headers().get("cookie").and_then(|v| v.to_str().ok());
    let sid = cookies::parse_cookie_header(cookie)
        .into_iter()
        .find(|(name, _)| name == cookies::SESSION_COOKIE)?
        .1;
    let session = shared.db.session_by_id(&sid).ok().flatten()?;
    let last_seen = session.last_seen.unwrap_or(0);
    if now_ms() - last_seen > LAST_SEEN_INTERVAL_MS {
        let user_agent = req.headers().get("user-agent").and_then(|v| v.to_str().ok());
        let _ = shared.db.touch_session(&session.id, user_agent);
    }
    Some(session)
}

fn is_gateway_path(path: &str) -> bool {
    path == "/__gw" || path.starts_with("/__gw/")
}

fn wants_html(req: &Request<Incoming>) -> bool {
    req.method() == hyper::Method::GET
        && req
            .headers()
            .get("accept")
            .and_then(|v| v.to_str().ok())
            .map(|value| value.contains("text/html"))
            .unwrap_or(false)
}

fn is_upgrade(req: &Request<Incoming>) -> bool {
    let has_upgrade = req.headers().get("upgrade").is_some();
    let conn_has = req
        .headers()
        .get("connection")
        .and_then(|v| v.to_str().ok())
        .map(|value| {
            value
                .split(',')
                .any(|token| token.trim().eq_ignore_ascii_case("upgrade"))
        })
        .unwrap_or(false);
    has_upgrade && conn_has
}

async fn route(
    shared: Arc<Shared>,
    conn: &ConnInfo,
    req: Request<Incoming>,
) -> AppResult<hyper::Response<ResBody>> {
    let path = req.uri().path().to_string();
    let user_agent = req
        .headers()
        .get("user-agent")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());
    let cookie = req
        .headers()
        .get("cookie")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());
    let service_worker = req
        .headers()
        .get("service-worker")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());

    if is_upgrade(&req) {
        let session = load_session(&shared, &req);
        let app = match &session {
            Some(s) => match &s.app_id {
                Some(id) => shared.apps.get(id).ok().flatten(),
                None => None,
            },
            None => None,
        };
        let (Some(session), Some(app)) = (session, app) else {
            return Ok(empty_response(vec![]).into_status(401));
        };
        return shared.proxy.upgrade(req, conn, &session, &app).await;
    }

    let session = load_session(&shared, &req);
    if is_gateway_path(&path) {
        return shared
            .gateway
            .handle(req, conn, session, user_agent.as_deref(), cookie.as_deref())
            .await;
    }
    if session.is_none() {
        if wants_html(&req) {
            return Ok(redirect_response("/__gw/login"));
        }
        return Err(HttpError::new(401, "Not logged in"));
    }
    let session = session.unwrap();
    let app = match &session.app_id {
        Some(id) => shared.apps.get(id)?,
        None => None,
    };
    let Some(app) = app else {
        if !wants_html(&req) {
            return Err(HttpError::new(409, "No app selected"));
        }
        if path == "/" {
            return shared
                .gateway
                .handle(req, conn, Some(session), user_agent.as_deref(), cookie.as_deref())
                .await;
        }
        return Ok(redirect_response("/"));
    };
    if service_worker.as_deref() == Some("script") {
        return Err(HttpError::new(403, "Service workers are blocked by onegate"));
    }
    shared.proxy.forward(req, conn, &session, &app).await
}

trait IntoStatus {
    fn into_status(self, status: u16) -> Self;
}

impl IntoStatus for hyper::Response<ResBody> {
    fn into_status(mut self, status: u16) -> Self {
        *self.status_mut() = hyper::StatusCode::from_u16(status).unwrap_or(hyper::StatusCode::UNAUTHORIZED);
        self
    }
}

async fn handle_request(
    shared: Arc<Shared>,
    conn: &ConnInfo,
    req: Request<Incoming>,
) -> hyper::Response<ResBody> {
    match route(shared, conn, req).await {
        Ok(response) => response,
        Err(err) => json_response(err.status, &json!({ "error": err.message }), vec![]),
    }
}

async fn serve_conn(shared: Arc<Shared>, stream: Box<dyn AsyncStream>, conn: ConnInfo) {
    let service = hyper::service::service_fn(move |req: Request<Incoming>| {
        let shared = shared.clone();
        let conn = conn.clone();
        async move { Ok::<_, Infallible>(handle_request(shared, &conn, req).await) }
    });
    let builder =
        hyper_util::server::conn::auto::Builder::new(hyper_util::rt::TokioExecutor::new());
    let _ = builder
        .serve_connection_with_upgrades(hyper_util::rt::TokioIo::new(stream), service)
        .await;
}

async fn serve_plain(listener: TcpListener, shared: Arc<Shared>) {
    loop {
        let Ok((stream, peer)) = listener.accept().await else {
            continue;
        };
        let local = stream.local_addr().ok();
        let conn = ConnInfo {
            tls: false,
            remote_ip: peer.ip().to_string(),
            local_ip: local.map(|addr| addr.ip()),
        };
        let shared = shared.clone();
        tokio::spawn(async move {
            let _ = stream.set_nodelay(true);
            serve_conn(shared, Box::new(stream), conn).await;
        });
    }
}

async fn serve_tls(listener: TcpListener, shared: Arc<Shared>) {
    loop {
        let Ok((stream, peer)) = listener.accept().await else {
            continue;
        };
        let local = stream.local_addr().ok();
        let shared = shared.clone();
        tokio::spawn(async move {
            let _ = stream.set_nodelay(true);
            let config = { shared.cert_manager.https_config.read().unwrap().clone() };
            let Some(config) = config else { return };
            let acceptor = tokio_rustls::TlsAcceptor::from(config);
            let Ok(tls) = acceptor.accept(stream).await else {
                return;
            };
            let conn = ConnInfo {
                tls: true,
                remote_ip: peer.ip().to_string(),
                local_ip: local.map(|addr| addr.ip()),
            };
            serve_conn(shared, Box::new(tls), conn).await;
        });
    }
}

fn log_links(kind: &str, port: u16, host: &str) {
    let protocol = if kind == "https" { "https" } else { "http" };
    println!("onegate {:<7}listening on {}:{}", kind, host, port);
    let ip = network::lan_address(None);
    let local_host = network::local_ip_host(&ip);
    if let Some(ip) = &ip {
        println!("    local      {}://{}:{}", protocol, ip, port);
    }
    if let Some(local_host) = &local_host {
        println!("    local      {}://{}:{}", protocol, local_host, port);
    }
}

async fn start_https(shared: &Arc<Shared>) -> anyhow::Result<bool> {
    let material = match shared.cert_manager.start().await? {
        Some(material) => material,
        None => return Ok(false),
    };
    let config = &shared.config;
    let listener = TcpListener::bind((config.host.as_str(), config.https.port))
        .await
        .map_err(|err| {
            anyhow::anyhow!(
                "Failed to listen on {}:{}: {}",
                config.host,
                config.https.port,
                err
            )
        })?;
    shared.cert_manager.mark_running();
    {
        let mut runtime = shared.runtime.write().unwrap();
        runtime.https_port = Some(config.https.port);
        runtime.certificate = Some(material.info.clone());
    }
    let task_shared = shared.clone();
    tokio::spawn(serve_tls(listener, task_shared));
    log_links("https", config.https.port, &config.host);
    Ok(true)
}

fn spawn_https_retry(shared: Arc<Shared>) {
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(cert::https_retry_interval()).await;
            shared.cert_manager.check().await;
            let running = shared.runtime.read().unwrap().https_port.is_some();
            if !running && shared.cert_manager.info().is_some() {
                match start_https(&shared).await {
                    Ok(true) => break,
                    Ok(false) => {}
                    Err(err) => eprintln!("HTTPS is not available yet: {}", err),
                }
            }
        }
    });
}

async fn server_main() -> anyhow::Result<()> {
    let config = config::load_config()?;
    let db = Arc::new(Db::open(&config.data_dir.join("onegate.db"))?);
    let (test_app_url, _test_app_task) = testapp::start_test_app().await?;
    let apps = Apps::new(db.clone(), test_app_url);
    let runtime: RuntimeHandle = Arc::new(std::sync::RwLock::new(RuntimeState::default()));
    let gateway = Gateway::new(&config, db.clone(), apps.clone(), runtime.clone());
    let proxy = Proxy::new(db.clone());
    let cert_manager = Arc::new(CertManager::new(&config));
    let shared = Arc::new(Shared {
        config: Arc::new(config.clone()),
        db,
        apps,
        gateway,
        proxy,
        runtime,
        cert_manager: cert_manager.clone(),
    });

    if config.http.enabled {
        let listener = TcpListener::bind((config.host.as_str(), config.http.port))
            .await
            .map_err(|err| {
                anyhow::anyhow!(
                    "Failed to listen on {}:{}: {}",
                    config.host,
                    config.http.port,
                    err
                )
            })?;
        shared.runtime.write().unwrap().http_port = Some(config.http.port);
        let task_shared = shared.clone();
        tokio::spawn(serve_plain(listener, task_shared));
        log_links("http", config.http.port, &config.host);
    }

    if config.https.enabled {
        let started = start_https(&shared).await;
        match started {
            Ok(true) => {
                cert_manager.spawn_scheduler();
            }
            Ok(false) => {
                cert_manager.spawn_scheduler();
                spawn_https_retry(shared.clone());
            }
            Err(err) => {
                if cert_manager.manual {
                    return Err(err);
                }
                eprintln!("HTTPS is not available yet: {}", err);
                eprintln!("The HTTP instance keeps running, the certificate is retried");
                cert_manager.spawn_scheduler();
                spawn_https_retry(shared.clone());
            }
        }
    }

    let _ = tokio::signal::ctrl_c().await;
    Ok(())
}

const USAGE: &str = "Usage:
  onegate add-user <name>
  onegate passwd <name>
  onegate del-user <name>
  onegate list-users";

fn ask_password() -> Result<String, String> {
    let password = rpassword::prompt_password("Password: ").map_err(|err| err.to_string())?;
    if password.is_empty() {
        return Err("Password must not be empty".to_string());
    }
    Ok(password)
}

fn iso_time(ms: i64) -> String {
    match chrono::DateTime::<chrono::Utc>::from_timestamp_millis(ms) {
        Some(dt) => dt.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string(),
        None => String::new(),
    }
}

fn run_cli(args: &[String]) -> i32 {
    let root = config::root_dir();
    let db = match Db::open(&root.join("data").join("onegate.db")) {
        Ok(db) => db,
        Err(err) => {
            eprintln!("{}", err);
            return 1;
        }
    };
    let command = args.first().map(String::as_str).unwrap_or("");
    let name = args.get(1).map(String::as_str).unwrap_or("");
    let result: Result<(), String> = (|| {
        if command == "list-users" {
            let users = db.list_users().map_err(|err| err.to_string())?;
            for user in users {
                println!("{}\t{}", user.name, iso_time(user.created_at));
            }
            return Ok(());
        }
        if name.is_empty() || !matches!(command, "add-user" | "passwd" | "del-user") {
            println!("{}", USAGE);
            std::process::exit(1);
        }
        let existing = db.user_by_name(name).map_err(|err| err.to_string())?;
        if command == "add-user" {
            if existing.is_some() {
                return Err(format!("User \"{}\" already exists", name));
            }
            let password = ask_password()?;
            let hash = auth::hash_password(&password);
            db.insert_user(name, &hash).map_err(|err| err.to_string())?;
            println!("Added user \"{}\"", name);
            return Ok(());
        }
        let Some(user) = existing else {
            return Err(format!("User \"{}\" does not exist", name));
        };
        if command == "passwd" {
            let password = ask_password()?;
            let hash = auth::hash_password(&password);
            db.update_password(user.id, &hash).map_err(|err| err.to_string())?;
            println!("Changed password of \"{}\"", name);
            return Ok(());
        }
        db.delete_user(user.id).map_err(|err| err.to_string())?;
        println!("Deleted user \"{}\" with all sessions and app state", name);
        Ok(())
    })();
    match result {
        Ok(()) => 0,
        Err(err) => {
            eprintln!("{}", err);
            1
        }
    }
}

#[allow(dead_code)]
fn _unused(_: AppResult<()>, _: SocketAddr, _: Duration, _: Incoming) {}

fn main() {
    client::install_crypto();
    let args: Vec<String> = std::env::args().skip(1).collect();
    if !args.is_empty() {
        std::process::exit(run_cli(&args));
    }
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");
    if let Err(err) = runtime.block_on(server_main()) {
        eprintln!("{}", err);
        std::process::exit(1);
    }
}
