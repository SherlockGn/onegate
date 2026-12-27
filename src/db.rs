use crate::config::BUILTIN_TEST_APP;
use crate::cookies::{default_path, is_expired, parse_set_cookie, Cookie};
use anyhow::Result;
use rusqlite::{params, Connection, OptionalExtension, Row};
use std::path::Path;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    app_id TEXT,
    created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS activity (
    id INTEGER PRIMARY KEY,
    at INTEGER NOT NULL,
    user_name TEXT,
    action TEXT NOT NULL,
    detail TEXT,
    ip TEXT
);
CREATE TABLE IF NOT EXISTS cookies (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    app_id TEXT NOT NULL,
    name TEXT NOT NULL,
    path TEXT NOT NULL,
    value TEXT NOT NULL,
    expires INTEGER,
    http_only INTEGER NOT NULL,
    secure INTEGER NOT NULL,
    same_site TEXT,
    PRIMARY KEY (user_id, app_id, name, path)
);
CREATE TABLE IF NOT EXISTS apps (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    target TEXT NOT NULL,
    created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS snapshots (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    app_id TEXT NOT NULL,
    data BLOB NOT NULL,
    size INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, app_id)
);
";

const SESSION_COLUMNS: [(&str, &str); 4] = [
    ("user_agent", "TEXT"),
    ("last_seen", "INTEGER"),
    ("fab_edge", "TEXT"),
    ("fab_ratio", "REAL"),
];
const ACTIVITY_KEEP: i64 = 5000;

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[derive(Clone, Debug)]
pub struct User {
    pub id: i64,
    pub name: String,
    pub password_hash: String,
    pub created_at: i64,
}

#[derive(Clone, Debug)]
pub struct Session {
    pub handle: i64,
    pub id: String,
    pub user_id: i64,
    pub app_id: Option<String>,
    pub last_seen: Option<i64>,
    pub fab_edge: Option<String>,
    pub fab_ratio: Option<f64>,
    pub user_name: String,
    pub user_agent: Option<String>,
    pub created_at: i64,
}

#[derive(Clone, Debug)]
pub struct SessionListRow {
    pub handle: i64,
    pub user_id: i64,
    pub app_id: Option<String>,
    pub created_at: i64,
    pub last_seen: Option<i64>,
    pub user_agent: Option<String>,
    pub user_name: String,
}

#[derive(Clone, Debug)]
pub struct HandleRow {
    pub handle: i64,
    pub id: String,
    pub user_id: i64,
    pub user_name: String,
}

#[derive(Clone, Debug)]
pub struct AppRow {
    pub id: String,
    pub name: String,
    pub target: String,
    pub created_at: i64,
}

#[derive(Clone, Debug)]
pub struct CookieRow {
    pub user_id: i64,
    pub app_id: String,
    pub name: String,
    pub path: String,
    pub value: String,
    pub expires: Option<i64>,
    pub http_only: bool,
    pub secure: bool,
    pub same_site: Option<String>,
}

impl CookieRow {
    pub fn to_cookie(&self) -> Cookie {
        Cookie {
            name: self.name.clone(),
            value: self.value.clone(),
            path: self.path.clone(),
            expires: self.expires,
            http_only: self.http_only,
            secure: self.secure,
            same_site: self.same_site.clone(),
        }
    }
}

#[derive(Clone, Debug)]
pub struct ActivityRow {
    pub at: i64,
    pub user_name: Option<String>,
    pub action: String,
    pub detail: Option<String>,
    pub ip: Option<String>,
}

#[derive(Clone, Debug)]
pub struct SnapshotInfo {
    pub app_id: String,
    pub size: i64,
    pub updated_at: i64,
}

pub struct Db {
    conn: Mutex<Connection>,
}

fn map_user(row: &Row<'_>) -> rusqlite::Result<User> {
    Ok(User {
        id: row.get("id")?,
        name: row.get("name")?,
        password_hash: row.get("password_hash")?,
        created_at: row.get("created_at")?,
    })
}

fn map_session(row: &Row<'_>) -> rusqlite::Result<Session> {
    Ok(Session {
        handle: row.get("handle")?,
        id: row.get("id")?,
        user_id: row.get("user_id")?,
        app_id: row.get("app_id")?,
        last_seen: row.get("last_seen")?,
        fab_edge: row.get("fab_edge")?,
        fab_ratio: row.get("fab_ratio")?,
        user_name: row.get("user_name")?,
        user_agent: None,
        created_at: 0,
    })
}

fn map_cookie(row: &Row<'_>) -> rusqlite::Result<CookieRow> {
    Ok(CookieRow {
        user_id: row.get("user_id")?,
        app_id: row.get("app_id")?,
        name: row.get("name")?,
        path: row.get("path")?,
        value: row.get("value")?,
        expires: row.get("expires")?,
        http_only: row.get::<_, i64>("http_only")? != 0,
        secure: row.get::<_, i64>("secure")? != 0,
        same_site: row.get("same_site")?,
    })
}

fn map_activity(row: &Row<'_>) -> rusqlite::Result<ActivityRow> {
    Ok(ActivityRow {
        at: row.get("at")?,
        user_name: row.get("user_name")?,
        action: row.get("action")?,
        detail: row.get("detail")?,
        ip: row.get("ip")?,
    })
}

fn map_app(row: &Row<'_>) -> rusqlite::Result<AppRow> {
    Ok(AppRow {
        id: row.get("id")?,
        name: row.get("name")?,
        target: row.get("target")?,
        created_at: row.get("created_at")?,
    })
}

impl Db {
    pub fn open(path: &Path) -> Result<Db> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let conn = Connection::open(path)?;
        conn.execute_batch("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;")?;
        let has_apps_table: bool = conn
            .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'apps'")?
            .exists([])?;
        conn.execute_batch(SCHEMA)?;
        let mut session_columns: Vec<String> = Vec::new();
        {
            let mut stmt = conn.prepare("PRAGMA table_info(sessions)")?;
            let rows = stmt.query_map([], |row| row.get::<_, String>(1))?;
            for name in rows {
                session_columns.push(name?);
            }
        }
        for (column, kind) in SESSION_COLUMNS {
            if !session_columns.iter().any(|name| name == column) {
                conn.execute_batch(&format!("ALTER TABLE sessions ADD COLUMN {} {}", column, kind))?;
            }
        }
        if !has_apps_table {
            let now = now_ms();
            for (id, name) in [
                ("test-a", "Test App A"),
                ("test-b", "Test App B"),
            ] {
                conn.execute(
                    "INSERT INTO apps (id, name, target, created_at) VALUES (?, ?, ?, ?)",
                    params![id, name, BUILTIN_TEST_APP, now],
                )?;
            }
        }
        Ok(Db { conn: Mutex::new(conn) })
    }

    pub fn user_by_name(&self, name: &str) -> Result<Option<User>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare_cached("SELECT * FROM users WHERE name = ?")?;
        let row = stmt.query_row(params![name], map_user).optional()?;
        Ok(row)
    }

    pub fn user_by_id(&self, id: i64) -> Result<Option<User>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare_cached("SELECT * FROM users WHERE id = ?")?;
        let row = stmt.query_row(params![id], map_user).optional()?;
        Ok(row)
    }

    pub fn list_users(&self) -> Result<Vec<User>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare_cached("SELECT id, name, created_at FROM users ORDER BY name")?;
        let rows = stmt.query_map([], |row| {
            Ok(User {
                id: row.get("id")?,
                name: row.get("name")?,
                password_hash: String::new(),
                created_at: row.get("created_at")?,
            })
        })?;
        let mut list = Vec::new();
        for row in rows {
            list.push(row?);
        }
        Ok(list)
    }

    pub fn insert_user(&self, name: &str, hash: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO users (name, password_hash, created_at) VALUES (?, ?, ?)",
            params![name, hash, now_ms()],
        )?;
        Ok(())
    }

    pub fn update_password(&self, id: i64, hash: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE users SET password_hash = ? WHERE id = ?",
            params![hash, id],
        )?;
        Ok(())
    }

    pub fn delete_user(&self, id: i64) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute("DELETE FROM users WHERE id = ?", params![id])?;
        Ok(())
    }

    pub fn list_apps(&self) -> Result<Vec<AppRow>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare_cached("SELECT * FROM apps ORDER BY created_at, id")?;
        let rows = stmt.query_map([], map_app)?;
        let mut list = Vec::new();
        for row in rows {
            list.push(row?);
        }
        Ok(list)
    }

    pub fn app_by_id(&self, id: &str) -> Result<Option<AppRow>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare_cached("SELECT * FROM apps WHERE id = ?")?;
        let row = stmt.query_row(params![id], map_app).optional()?;
        Ok(row)
    }

    pub fn insert_app(&self, id: &str, name: &str, target: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO apps (id, name, target, created_at) VALUES (?, ?, ?, ?)",
            params![id, name, target, now_ms()],
        )?;
        Ok(())
    }

    pub fn update_app(&self, id: &str, name: &str, target: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE apps SET name = ?, target = ? WHERE id = ?",
            params![name, target, id],
        )?;
        Ok(())
    }

    pub fn delete_app(&self, id: &str) -> Result<()> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        tx.execute("UPDATE sessions SET app_id = NULL WHERE app_id = ?", params![id])?;
        tx.execute("DELETE FROM cookies WHERE app_id = ?", params![id])?;
        tx.execute("DELETE FROM snapshots WHERE app_id = ?", params![id])?;
        tx.execute("DELETE FROM apps WHERE id = ?", params![id])?;
        tx.commit()?;
        Ok(())
    }

    pub fn reset_app_state(&self, user_id: i64, app_id: &str) -> Result<()> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        tx.execute(
            "DELETE FROM cookies WHERE user_id = ? AND app_id = ?",
            params![user_id, app_id],
        )?;
        tx.execute(
            "DELETE FROM snapshots WHERE user_id = ? AND app_id = ?",
            params![user_id, app_id],
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn insert_session(&self, id: &str, user_id: i64, user_agent: Option<&str>) -> Result<()> {
        let now = now_ms();
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO sessions (id, user_id, created_at, last_seen, user_agent) VALUES (?, ?, ?, ?, ?)",
            params![id, user_id, now, now, user_agent],
        )?;
        Ok(())
    }

    pub fn session_by_id(&self, id: &str) -> Result<Option<Session>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare_cached(
            "SELECT s.rowid AS handle, s.id, s.user_id, s.app_id, s.last_seen, s.fab_edge, s.fab_ratio,
                    u.name AS user_name
             FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ?",
        )?;
        let row = stmt.query_row(params![id], map_session).optional()?;
        Ok(row)
    }

    pub fn list_sessions(&self) -> Result<Vec<SessionListRow>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare_cached(
            "SELECT s.rowid AS handle, s.user_id, s.app_id, s.created_at, s.last_seen, s.user_agent,
                    u.name AS user_name
             FROM sessions s JOIN users u ON u.id = s.user_id ORDER BY s.last_seen DESC",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok(SessionListRow {
                handle: row.get("handle")?,
                user_id: row.get("user_id")?,
                app_id: row.get("app_id")?,
                created_at: row.get("created_at")?,
                last_seen: row.get("last_seen")?,
                user_agent: row.get("user_agent")?,
                user_name: row.get("user_name")?,
            })
        })?;
        let mut list = Vec::new();
        for row in rows {
            list.push(row?);
        }
        Ok(list)
    }

    pub fn session_by_handle(&self, handle: i64) -> Result<Option<HandleRow>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare_cached(
            "SELECT s.rowid AS handle, s.id, s.user_id, u.name AS user_name
             FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.rowid = ?",
        )?;
        let row = stmt
            .query_row(params![handle], |row| {
                Ok(HandleRow {
                    handle: row.get("handle")?,
                    id: row.get("id")?,
                    user_id: row.get("user_id")?,
                    user_name: row.get("user_name")?,
                })
            })
            .optional()?;
        Ok(row)
    }

    pub fn touch_session(&self, id: &str, user_agent: Option<&str>) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE sessions SET last_seen = ?, user_agent = ? WHERE id = ?",
            params![now_ms(), user_agent, id],
        )?;
        Ok(())
    }

    pub fn set_fab_position(&self, id: &str, edge: &str, ratio: f64) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE sessions SET fab_edge = ?, fab_ratio = ? WHERE id = ?",
            params![edge, ratio, id],
        )?;
        Ok(())
    }

    pub fn set_session_app(&self, id: &str, app_id: Option<&str>) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE sessions SET app_id = ? WHERE id = ?",
            params![app_id, id],
        )?;
        Ok(())
    }

    pub fn delete_session(&self, id: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute("DELETE FROM sessions WHERE id = ?", params![id])?;
        Ok(())
    }

    pub fn add_activity(
        &self,
        user_name: Option<&str>,
        action: &str,
        detail: Option<&str>,
        ip: Option<&str>,
    ) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO activity (at, user_name, action, detail, ip) VALUES (?, ?, ?, ?, ?)",
            params![now_ms(), user_name, action, detail, ip],
        )?;
        conn.execute(
            "DELETE FROM activity WHERE id <= (SELECT MAX(id) FROM activity) - ?",
            params![ACTIVITY_KEEP],
        )?;
        Ok(())
    }

    pub fn list_cookies(&self, user_id: i64, app_id: &str) -> Result<Vec<CookieRow>> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "DELETE FROM cookies WHERE expires IS NOT NULL AND expires <= ?",
            params![now_ms()],
        )?;
        let mut stmt =
            conn.prepare_cached("SELECT * FROM cookies WHERE user_id = ? AND app_id = ?")?;
        let rows = stmt.query_map(params![user_id, app_id], map_cookie)?;
        let mut list = Vec::new();
        for row in rows {
            list.push(row?);
        }
        Ok(list)
    }

    pub fn upsert_cookie(&self, user_id: i64, app_id: &str, cookie: &Cookie) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO cookies (user_id, app_id, name, path, value, expires, http_only, secure, same_site)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (user_id, app_id, name, path) DO UPDATE SET
                value = excluded.value, expires = excluded.expires, http_only = excluded.http_only,
                secure = excluded.secure, same_site = excluded.same_site",
            params![
                user_id,
                app_id,
                cookie.name,
                cookie.path,
                cookie.value,
                cookie.expires,
                cookie.http_only as i64,
                cookie.secure as i64,
                cookie.same_site
            ],
        )?;
        Ok(())
    }

    pub fn update_cookie_value(
        &self,
        user_id: i64,
        app_id: &str,
        name: &str,
        cookie_path: &str,
        value: &str,
    ) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE cookies SET value = ? WHERE user_id = ? AND app_id = ? AND name = ? AND path = ?",
            params![value, user_id, app_id, name, cookie_path],
        )?;
        Ok(())
    }

    pub fn delete_cookie(&self, user_id: i64, app_id: &str, name: &str, cookie_path: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "DELETE FROM cookies WHERE user_id = ? AND app_id = ? AND name = ? AND path = ?",
            params![user_id, app_id, name, cookie_path],
        )?;
        Ok(())
    }

    pub fn upsert_snapshot(&self, user_id: i64, app_id: &str, data: &[u8]) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO snapshots (user_id, app_id, data, size, updated_at) VALUES (?, ?, ?, ?, ?)
             ON CONFLICT (user_id, app_id) DO UPDATE SET
                data = excluded.data, size = excluded.size, updated_at = excluded.updated_at",
            params![user_id, app_id, data, data.len() as i64, now_ms()],
        )?;
        Ok(())
    }

    pub fn snapshot_for(&self, user_id: i64, app_id: &str) -> Result<Option<Vec<u8>>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt =
            conn.prepare_cached("SELECT data FROM snapshots WHERE user_id = ? AND app_id = ?")?;
        let data: Option<Vec<u8>> = stmt
            .query_row(params![user_id, app_id], |row| row.get(0))
            .optional()?;
        Ok(data)
    }

    pub fn snapshot_list(&self, user_id: i64) -> Result<Vec<SnapshotInfo>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare_cached("SELECT app_id, size, updated_at FROM snapshots WHERE user_id = ?")?;
        let rows = stmt.query_map(params![user_id], |row| {
            Ok(SnapshotInfo {
                app_id: row.get("app_id")?,
                size: row.get("size")?,
                updated_at: row.get("updated_at")?,
            })
        })?;
        let mut list = Vec::new();
        for row in rows {
            list.push(row?);
        }
        Ok(list)
    }

    pub fn list_activity(&self, limit: i64, offset: i64, activity_type: Option<&str>) -> Result<Vec<ActivityRow>> {
        let conn = self.conn.lock().unwrap();
        let mut list = Vec::new();
        if let Some(activity_type) = activity_type {
            let mut stmt = conn.prepare_cached(
                "SELECT * FROM activity WHERE action = ? ORDER BY id DESC LIMIT ? OFFSET ?",
            )?;
            let rows = stmt.query_map(params![activity_type, limit, offset], map_activity)?;
            for row in rows {
                list.push(row?);
            }
        } else {
            let mut stmt =
                conn.prepare_cached("SELECT * FROM activity ORDER BY id DESC LIMIT ? OFFSET ?")?;
            let rows = stmt.query_map(params![limit, offset], map_activity)?;
            for row in rows {
                list.push(row?);
            }
        }
        Ok(list)
    }

    pub fn count_activity(&self, activity_type: Option<&str>) -> Result<i64> {
        let conn = self.conn.lock().unwrap();
        let count: i64 = match activity_type {
            Some(activity_type) => conn
                .prepare_cached("SELECT COUNT(*) AS n FROM activity WHERE action = ?")?
                .query_row(params![activity_type], |row| row.get(0))?,
            None => conn
                .prepare_cached("SELECT COUNT(*) AS n FROM activity")?
                .query_row([], |row| row.get(0))?,
        };
        Ok(count)
    }

    pub fn list_activity_types(&self) -> Result<Vec<String>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare_cached("SELECT DISTINCT action FROM activity ORDER BY action")?;
        let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
        let mut list = Vec::new();
        for row in rows {
            list.push(row?);
        }
        Ok(list)
    }
}

#[allow(dead_code)]
pub fn cookie_row_from_parsed(
    user_id: i64,
    app_id: &str,
    raw: &str,
    request_path: &str,
    now: i64,
) -> CookieRow {
    let parsed = parse_set_cookie(raw, request_path, now);
    let _ = (default_path(request_path), is_expired(&parsed, now));
    CookieRow {
        user_id,
        app_id: app_id.to_string(),
        name: parsed.name,
        path: parsed.path,
        value: parsed.value,
        expires: parsed.expires,
        http_only: parsed.http_only,
        secure: parsed.secure,
        same_site: parsed.same_site,
    }
}
