import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { BUILTIN_TEST_APP, rootDir } from './config.js'

const SCHEMA = `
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
`

const SESSION_COLUMNS = {
    user_agent: 'TEXT',
    last_seen: 'INTEGER',
    fab_edge: 'TEXT',
    fab_ratio: 'REAL'
}
const ACTIVITY_KEEP = 5000

const seedApps = [
    { id: 'test-a', name: 'Test App A', target: BUILTIN_TEST_APP },
    { id: 'test-b', name: 'Test App B', target: BUILTIN_TEST_APP }
]

export function openDb() {
    const dataDir = path.join(rootDir, 'data')
    mkdirSync(dataDir, { recursive: true })
    const db = new DatabaseSync(path.join(dataDir, 'onegate.db'))
    db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;')
    const hasAppsTable = Boolean(
        db
            .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'apps'")
            .get()
    )
    db.exec(SCHEMA)
    const sessionColumns = new Set(
        db.prepare('PRAGMA table_info(sessions)').all().map(c => c.name)
    )
    for (const [column, type] of Object.entries(SESSION_COLUMNS)) {
        if (!sessionColumns.has(column)) {
            db.exec(`ALTER TABLE sessions ADD COLUMN ${column} ${type}`)
        }
    }

    const sql = {
        userByName: db.prepare('SELECT * FROM users WHERE name = ?'),
        userById: db.prepare('SELECT * FROM users WHERE id = ?'),
        listUsers: db.prepare('SELECT id, name, created_at FROM users ORDER BY name'),
        insertUser: db.prepare(
            'INSERT INTO users (name, password_hash, created_at) VALUES (?, ?, ?)'
        ),
        updatePassword: db.prepare(
            'UPDATE users SET password_hash = ? WHERE id = ?'
        ),
        deleteUser: db.prepare('DELETE FROM users WHERE id = ?'),
        listApps: db.prepare('SELECT * FROM apps ORDER BY created_at, id'),
        appById: db.prepare('SELECT * FROM apps WHERE id = ?'),
        insertApp: db.prepare(
            'INSERT INTO apps (id, name, target, created_at) VALUES (?, ?, ?, ?)'
        ),
        updateApp: db.prepare('UPDATE apps SET name = ?, target = ? WHERE id = ?'),
        deleteApp: db.prepare('DELETE FROM apps WHERE id = ?'),
        deleteAppCookies: db.prepare('DELETE FROM cookies WHERE app_id = ?'),
        deleteAppSnapshots: db.prepare('DELETE FROM snapshots WHERE app_id = ?'),
        detachAppSessions: db.prepare(
            'UPDATE sessions SET app_id = NULL WHERE app_id = ?'
        ),
        insertSession: db.prepare(
            'INSERT INTO sessions (id, user_id, created_at, last_seen, user_agent) VALUES (?, ?, ?, ?, ?)'
        ),
        sessionById: db.prepare(
            `SELECT s.rowid AS handle, s.id, s.user_id, s.app_id, s.last_seen, s.fab_edge, s.fab_ratio,
                    u.name AS user_name
             FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ?`
        ),
        listSessions: db.prepare(
            `SELECT s.rowid AS handle, s.user_id, s.app_id, s.created_at, s.last_seen, s.user_agent,
                    u.name AS user_name
             FROM sessions s JOIN users u ON u.id = s.user_id ORDER BY s.last_seen DESC`
        ),
        sessionByHandle: db.prepare(
            `SELECT s.rowid AS handle, s.id, s.user_id, u.name AS user_name
             FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.rowid = ?`
        ),
        touchSession: db.prepare(
            'UPDATE sessions SET last_seen = ?, user_agent = ? WHERE id = ?'
        ),
        setFabPosition: db.prepare(
            'UPDATE sessions SET fab_edge = ?, fab_ratio = ? WHERE id = ?'
        ),
        deleteUserAppCookies: db.prepare(
            'DELETE FROM cookies WHERE user_id = ? AND app_id = ?'
        ),
        deleteUserAppSnapshot: db.prepare(
            'DELETE FROM snapshots WHERE user_id = ? AND app_id = ?'
        ),
        insertActivity: db.prepare(
            'INSERT INTO activity (at, user_name, action, detail, ip) VALUES (?, ?, ?, ?, ?)'
        ),
        pruneActivity: db.prepare(
            'DELETE FROM activity WHERE id <= (SELECT MAX(id) FROM activity) - ?'
        ),
        listActivity: db.prepare(
            'SELECT * FROM activity ORDER BY id DESC LIMIT ? OFFSET ?'
        ),
        listActivityByType: db.prepare(
            'SELECT * FROM activity WHERE action = ? ORDER BY id DESC LIMIT ? OFFSET ?'
        ),
        countActivity: db.prepare('SELECT COUNT(*) AS n FROM activity'),
        countActivityByType: db.prepare(
            'SELECT COUNT(*) AS n FROM activity WHERE action = ?'
        ),
        listActivityTypes: db.prepare(
            'SELECT DISTINCT action FROM activity ORDER BY action'
        ),
        setSessionApp: db.prepare('UPDATE sessions SET app_id = ? WHERE id = ?'),
        deleteSession: db.prepare('DELETE FROM sessions WHERE id = ?'),
        cookiesFor: db.prepare(
            'SELECT * FROM cookies WHERE user_id = ? AND app_id = ?'
        ),
        upsertCookie: db.prepare(
            `INSERT INTO cookies (user_id, app_id, name, path, value, expires, http_only, secure, same_site)
             VALUES ($userId, $appId, $name, $path, $value, $expires, $httpOnly, $secure, $sameSite)
             ON CONFLICT (user_id, app_id, name, path) DO UPDATE SET
                value = excluded.value, expires = excluded.expires, http_only = excluded.http_only,
                secure = excluded.secure, same_site = excluded.same_site`
        ),
        updateCookieValue: db.prepare(
            'UPDATE cookies SET value = ? WHERE user_id = ? AND app_id = ? AND name = ? AND path = ?'
        ),
        deleteCookie: db.prepare(
            'DELETE FROM cookies WHERE user_id = ? AND app_id = ? AND name = ? AND path = ?'
        ),
        deleteExpiredCookies: db.prepare(
            'DELETE FROM cookies WHERE expires IS NOT NULL AND expires <= ?'
        ),
        upsertSnapshot: db.prepare(
            `INSERT INTO snapshots (user_id, app_id, data, size, updated_at) VALUES (?, ?, ?, ?, ?)
             ON CONFLICT (user_id, app_id) DO UPDATE SET
                data = excluded.data, size = excluded.size, updated_at = excluded.updated_at`
        ),
        snapshotFor: db.prepare(
            'SELECT data FROM snapshots WHERE user_id = ? AND app_id = ?'
        ),
        snapshotList: db.prepare(
            'SELECT app_id, size, updated_at FROM snapshots WHERE user_id = ?'
        )
    }

    function transaction(work) {
        db.exec('BEGIN')
        try {
            work()
            db.exec('COMMIT')
        } catch (err) {
            db.exec('ROLLBACK')
            throw err
        }
    }

    function deleteApp(id) {
        transaction(() => {
            sql.detachAppSessions.run(id)
            sql.deleteAppCookies.run(id)
            sql.deleteAppSnapshots.run(id)
            sql.deleteApp.run(id)
        })
    }

    function resetAppState(userId, appId) {
        transaction(() => {
            sql.deleteUserAppCookies.run(userId, appId)
            sql.deleteUserAppSnapshot.run(userId, appId)
        })
    }

    function addActivity({ userName, action, detail, ip }) {
        sql.insertActivity.run(Date.now(), userName ?? null, action, detail ?? null, ip ?? null)
        sql.pruneActivity.run(ACTIVITY_KEEP)
    }

    if (!hasAppsTable) {
        for (const app of seedApps) {
            sql.insertApp.run(app.id, app.name, app.target, Date.now())
        }
    }

    return {
        userByName: name => sql.userByName.get(name),
        userById: id => sql.userById.get(id),
        listUsers: () => sql.listUsers.all(),
        insertUser: (name, hash) => sql.insertUser.run(name, hash, Date.now()),
        updatePassword: (id, hash) => sql.updatePassword.run(hash, id),
        deleteUser: id => sql.deleteUser.run(id),
        listApps: () => sql.listApps.all(),
        appById: id => sql.appById.get(id),
        insertApp: (id, name, target) =>
            sql.insertApp.run(id, name, target, Date.now()),
        updateApp: (id, name, target) => sql.updateApp.run(name, target, id),
        deleteApp,
        insertSession: (id, userId, userAgent) =>
            sql.insertSession.run(id, userId, Date.now(), Date.now(), userAgent),
        sessionById: id => sql.sessionById.get(id),
        listSessions: () => sql.listSessions.all(),
        sessionByHandle: handle => sql.sessionByHandle.get(handle),
        touchSession: (id, userAgent) =>
            sql.touchSession.run(Date.now(), userAgent, id),
        setFabPosition: (id, edge, ratio) =>
            sql.setFabPosition.run(edge, ratio, id),
        resetAppState,
        addActivity,
        listActivity: (limit, offset = 0, type = null) =>
            type
                ? sql.listActivityByType.all(type, limit, offset)
                : sql.listActivity.all(limit, offset),
        countActivity: type =>
            type ? sql.countActivityByType.get(type).n : sql.countActivity.get().n,
        listActivityTypes: () => sql.listActivityTypes.all().map(row => row.action),
        setSessionApp: (id, appId) => sql.setSessionApp.run(appId, id),
        deleteSession: id => sql.deleteSession.run(id),
        cookiesFor: (userId, appId) => {
            sql.deleteExpiredCookies.run(Date.now())
            return sql.cookiesFor.all(userId, appId)
        },
        upsertCookie: (userId, appId, c) =>
            sql.upsertCookie.run({
                userId,
                appId,
                name: c.name,
                path: c.path,
                value: c.value,
                expires: c.expires,
                httpOnly: c.httpOnly ? 1 : 0,
                secure: c.secure ? 1 : 0,
                sameSite: c.sameSite
            }),
        updateCookieValue: (userId, appId, name, cookiePath, value) =>
            sql.updateCookieValue.run(value, userId, appId, name, cookiePath),
        deleteCookie: (userId, appId, name, cookiePath) =>
            sql.deleteCookie.run(userId, appId, name, cookiePath),
        upsertSnapshot: (userId, appId, data) =>
            sql.upsertSnapshot.run(
                userId,
                appId,
                data,
                data.length,
                Date.now()
            ),
        snapshotFor: (userId, appId) =>
            sql.snapshotFor.get(userId, appId)?.data ?? null,
        snapshotList: userId => sql.snapshotList.all(userId)
    }
}
