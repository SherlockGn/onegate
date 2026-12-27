use crate::config::BUILTIN_TEST_APP;
use crate::http_util::{js_string, AppResult, HttpError};
use crate::proxy;
use serde_json::Value;
use std::sync::Arc;
use std::time::Duration;
use url::Url;

const STATUS_TIMEOUT_MS: u64 = 2500;

#[derive(Clone, Debug)]
pub struct App {
    pub id: String,
    pub name: String,
    pub target: String,
    pub builtin: bool,
    pub url: Url,
    pub start_path: String,
}

#[derive(Clone)]
pub struct Apps {
    db: Arc<crate::db::Db>,
    test_app_url: Url,
}

fn random_app_id() -> String {
    use rand::RngCore;
    let mut bytes = [0u8; 4];
    rand::rng().fill_bytes(&mut bytes);
    bytes.iter().map(|b| format!("{:02x}", b)).collect()
}

fn clean_name(name: Option<&Value>) -> AppResult<String> {
    let text = js_string(name).trim().to_string();
    if text.is_empty() {
        return Err(HttpError::new(400, "Name must not be empty"));
    }
    Ok(text)
}

fn clean_target(target: Option<&Value>) -> AppResult<String> {
    let text = js_string(target).trim().to_string();
    if text == BUILTIN_TEST_APP {
        return Ok(text);
    }
    match Url::parse(&text) {
        Ok(url) if url.scheme() == "http" || url.scheme() == "https" => Ok(text),
        _ => Err(HttpError::new(
            400,
            format!("Target must be an http(s) URL or {}", BUILTIN_TEST_APP),
        )),
    }
}

impl Apps {
    pub fn new(db: Arc<crate::db::Db>, test_app_url: Url) -> Apps {
        Apps { db, test_app_url }
    }

    fn resolve(&self, row: Option<crate::db::AppRow>) -> AppResult<Option<App>> {
        let Some(row) = row else { return Ok(None) };
        let builtin = row.target == BUILTIN_TEST_APP;
        let url = if builtin {
            self.test_app_url.clone()
        } else {
            Url::parse(&row.target).map_err(|err| HttpError::new(500, err.to_string()))?
        };
        let start_path = if builtin {
            "/".to_string()
        } else {
            let query = url.query().map(|q| format!("?{}", q)).unwrap_or_default();
            format!("{}{}", url.path(), query)
        };
        Ok(Some(App {
            id: row.id,
            name: row.name,
            target: row.target,
            builtin,
            url,
            start_path,
        }))
    }

    pub fn get(&self, id: &str) -> AppResult<Option<App>> {
        self.resolve(self.db.app_by_id(id)?)
    }

    pub fn existing(&self, id: &str) -> AppResult<App> {
        match self.get(id)? {
            Some(app) => Ok(app),
            None => Err(HttpError::new(404, format!("Unknown app \"{}\"", id))),
        }
    }

    pub fn list(&self) -> AppResult<Vec<App>> {
        let mut list = Vec::new();
        for row in self.db.list_apps()? {
            if let Some(app) = self.resolve(Some(row))? {
                list.push(app);
            }
        }
        Ok(list)
    }

    async fn is_online(app: &App) -> bool {
        if app.builtin {
            return true;
        }
        match tokio::time::timeout(
            Duration::from_millis(STATUS_TIMEOUT_MS),
            proxy::probe_head(&app.url),
        )
        .await
        {
            Ok(ok) => ok,
            Err(_) => false,
        }
    }

    pub async fn status_list(&self) -> AppResult<Vec<Value>> {
        let list = self.list()?;
        let checks = futures_util::future::join_all(list.iter().map(|app| Self::is_online(app)));
        let results = checks.await;
        Ok(list
            .iter()
            .zip(results)
            .map(|(app, online)| serde_json::json!({ "id": app.id, "online": online }))
            .collect())
    }

    pub fn add(&self, body: &Value) -> AppResult<String> {
        let name = clean_name(body.get("name"))?;
        let target = clean_target(body.get("target"))?;
        let mut id = random_app_id();
        while self.db.app_by_id(&id)?.is_some() {
            id = random_app_id();
        }
        self.db.insert_app(&id, &name, &target)?;
        Ok(id)
    }

    pub fn update(&self, id: &str, body: &Value) -> AppResult<()> {
        self.existing(id)?;
        let name = clean_name(body.get("name"))?;
        let target = clean_target(body.get("target"))?;
        self.db.update_app(id, &name, &target)?;
        Ok(())
    }

    pub fn remove(&self, id: &str) -> AppResult<()> {
        self.existing(id)?;
        self.db.delete_app(id)?;
        Ok(())
    }
}
