import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import http from 'node:http'
import path from 'node:path'
import { rootDir } from './config.js'
import { parseCookieHeader } from './cookies.js'
import { HttpError, readJson, sendEmpty, sendJson } from './http-util.js'

export const TEST_APP_NAME_HEADER = 'x-onegate-app-name'

const DIR = path.join(rootDir, 'testapp')
const ONE_YEAR_SECONDS = 365 * 24 * 60 * 60
const COOKIE_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const COOKIE_VALUE = /^[\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]*$/

const FILES = {
    '/': ['index.html', 'text/html; charset=utf-8'],
    '/testapp.js': ['testapp.js', 'text/javascript; charset=utf-8'],
    '/testapp.css': ['testapp.css', 'text/css; charset=utf-8']
}

function escapeHtml(text) {
    return text.replace(
        /[&<>"']/g,
        char =>
            ({
                '&': '&amp;',
                '<': '&lt;',
                '>': '&gt;',
                '"': '&quot;',
                "'": '&#39;'
            })[char]
    )
}

async function sendFile(res, pathname, appName) {
    const [file, type] = FILES[pathname]
    let body = await readFile(path.join(DIR, file))
    if (file === 'index.html') {
        body = Buffer.from(
            body.toString('utf8').replaceAll('{{name}}', escapeHtml(appName))
        )
    }
    res.writeHead(200, {
        'content-type': type,
        'content-length': body.length,
        'cache-control': 'no-cache'
    })
    res.end(body)
}

async function setHttpOnlyCookie(req, res) {
    const { name, value, path: cookiePath } = await readJson(req)
    if (!COOKIE_NAME.test(name ?? '')) {
        throw new HttpError(400, 'Invalid cookie name')
    }
    if (!COOKIE_VALUE.test(value ?? '')) {
        throw new HttpError(400, 'Invalid cookie value')
    }
    if (!String(cookiePath ?? '').startsWith('/')) {
        throw new HttpError(400, 'Cookie path must start with /')
    }
    sendEmpty(res, {
        'set-cookie': `${name}=${value}; Path=${cookiePath}; Max-Age=${ONE_YEAR_SECONDS}; HttpOnly; SameSite=Lax`
    })
}

function appNameOf(req) {
    const header = req.headers[TEST_APP_NAME_HEADER]
    return header ? decodeURIComponent(header) : 'Test App'
}

async function route(req, res) {
    const { pathname } = new URL(req.url, 'http://testapp')
    if (req.method === 'GET' && pathname in FILES) {
        await sendFile(res, pathname, appNameOf(req))
        return
    }
    if (req.method === 'GET' && pathname.endsWith('/cookies.json')) {
        sendJson(res, 200, parseCookieHeader(req.headers.cookie))
        return
    }
    if (req.method === 'POST' && pathname === '/api/cookies') {
        await setHttpOnlyCookie(req, res)
        return
    }
    throw new HttpError(404, 'Not found')
}

async function handle(req, res) {
    try {
        await route(req, res)
    } catch (err) {
        if (!(err instanceof HttpError)) {
            console.error(err)
        }
        sendJson(res, err.status ?? 500, { error: err.message })
    }
}

export async function startTestApp() {
    const server = http.createServer(handle)
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    return new URL(`http://127.0.0.1:${server.address().port}`)
}
