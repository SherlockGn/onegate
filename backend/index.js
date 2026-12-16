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
import { createCertificateManager } from './localip-cert.js'
import { lanAddress, localIpHost } from './network.js'

const config = await loadConfig()
const db = openDb()
const apps = createApps({ db, testAppUrl: await startTestApp() })

// What is running right now. The picker panel and the startup log read it.
const runtime = {
    http: null,
    https: null,
    certificate: null
}

const gateway = await createGateway({ config, db, apps, runtime })
const proxy = createProxy({ db })

const LAST_SEEN_INTERVAL_MS = 60 * 1000
const HTTPS_RETRY_INTERVAL_MS = 60 * 1000

let httpsServer = null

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

function listen(server, port, host) {
    return new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(port, host, () => resolve())
    })
}

// The startup log names the addresses the instances answer on.
function logLinks(kind, port) {
    const protocol = kind === 'https' ? 'https' : 'http'
    console.log(`onegate ${kind.padEnd(7)}listening on ${config.host}:${port}`)
    const ip = lanAddress()
    const host = localIpHost(ip)
    if (ip) {
        console.log(`    local      ${protocol}://${ip}:${port}`)
    }
    if (host) {
        console.log(`    local      ${protocol}://${host}:${port}`)
    }
}

const certManager = createCertificateManager({
    config,
    onChange: async material => {
        runtime.certificate = material.info
        if (httpsServer) {
            // The new certificate is used by new connections only: the running
            // server stays up, so there is no downtime.
            httpsServer.setSecureContext({
                key: material.key,
                cert: material.cert
            })
            console.log('The new certificate is in use')
        }
    }
})

async function startHttps() {
    const material = await certManager.start()
    if (!material) {
        return false
    }
    const server = https.createServer({ key: material.key, cert: material.cert })
    server.on('request', handleRequest)
    server.on('upgrade', handleUpgrade)
    await listen(server, config.https.port, config.host)
    httpsServer = server
    runtime.https = { port: config.https.port }
    runtime.certificate = material.info
    logLinks('https', config.https.port)
    return true
}

// Without a certificate the HTTP instance keeps running and the HTTPS
// instance starts as soon as one arrives.
function retryHttps() {
    const timer = setInterval(async () => {
        try {
            await certManager.check()
            if (!httpsServer && certManager.info()) {
                await startHttps()
                clearInterval(timer)
                certManager.schedule()
            }
        } catch (err) {
            console.warn(`HTTPS is not available yet: ${err.message}`)
        }
    }, HTTPS_RETRY_INTERVAL_MS)
    timer.unref?.()
}

if (config.http.enabled) {
    const server = http.createServer()
    server.on('request', handleRequest)
    server.on('upgrade', handleUpgrade)
    await listen(server, config.http.port, config.host)
    runtime.http = { port: config.http.port }
    logLinks('http', config.http.port)
}

if (config.https.enabled) {
    try {
        const started = await startHttps()
        certManager.schedule()
        if (!started) {
            retryHttps()
        }
    } catch (err) {
        if (certManager.manual) {
            throw err
        }
        console.warn(`HTTPS is not available yet: ${err.message}`)
        console.warn('The HTTP instance keeps running, the certificate is retried')
        retryHttps()
    }
}
