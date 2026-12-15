import http from 'node:http'
import https from 'node:https'
import { loadConfig } from './config.js'
import { parseCookieHeader, SESSION_COOKIE } from './cookies.js'
import { openDb } from './db.js'
import { createApps } from './apps.js'
import { createGateway } from './gateway.js'
import { HttpError, redirect, sendJson, wantsHtml } from './http-util.js'
import { createProxy } from './proxy.js'
import { startTestApp } from './testapp.js'

const config = await loadConfig()
const db = openDb()
const apps = createApps({ db, testAppUrl: await startTestApp() })
const gateway = await createGateway({ config, db, apps })
const proxy = createProxy({ db, secureGateway: Boolean(config.tls) })

const LAST_SEEN_INTERVAL_MS = 60 * 1000

function loadSession(req) {
    const sid = parseCookieHeader(req.headers.cookie).find(
        c => c.name === SESSION_COOKIE
    )
    const session = sid ? db.sessionById(sid.value) : undefined
    if (session && Date.now() - (session.last_seen ?? 0) > LAST_SEEN_INTERVAL_MS) {
        db.touchSession(session.id, req.headers['user-agent'] ?? null)
    }
    return session
}

function isGatewayPath(pathname) {
    return pathname === '/__gw' || pathname.startsWith('/__gw/')
}

async function route(req, res) {
    const url = new URL(req.url, 'http://gateway')
    const session = loadSession(req)
    if (isGatewayPath(url.pathname)) {
        await gateway(req, res, url, session)
        return
    }
    if (!session) {
        if (wantsHtml(req)) {
            redirect(res, '/__gw/login')
            return
        }
        throw new HttpError(401, 'Not logged in')
    }
    const app = session.app_id ? apps.get(session.app_id) : undefined
    if (!app) {
        if (!wantsHtml(req)) {
            throw new HttpError(409, 'No app selected')
        }
        // The root belongs to onegate while no app is open: it is the picker and the PWA entry.
        if (url.pathname === '/') {
            await gateway(req, res, url, session)
            return
        }
        redirect(res, '/')
        return
    }
    if (req.headers['service-worker'] === 'script') {
        throw new HttpError(403, 'Service workers are blocked by onegate')
    }
    await proxy.forward(req, res, session, app)
}

async function handleRequest(req, res) {
    try {
        await route(req, res)
    } catch (err) {
        if (!(err instanceof HttpError)) {
            console.error(err)
        }
        if (res.headersSent) {
            res.destroy()
            return
        }
        sendJson(res, err.status ?? 500, { error: err.message })
    }
}

async function handleUpgrade(req, socket, head) {
    try {
        const session = loadSession(req)
        const app = session?.app_id ? apps.get(session.app_id) : undefined
        if (!app) {
            socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n')
            return
        }
        await proxy.upgrade(req, socket, head, session, app)
    } catch (err) {
        if (err.code !== 'ECONNRESET') {
            console.error(err)
        }
        socket.destroy()
    }
}

const server = config.tls
    ? https.createServer({ key: config.tls.key, cert: config.tls.cert })
    : http.createServer()
server.on('request', handleRequest)
server.on('upgrade', handleUpgrade)
server.listen(config.port, config.host)
console.log(
    `onegate listening on ${config.tls ? 'https' : 'http'}://${config.host}:${config.port}`
)
