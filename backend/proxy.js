import { once } from 'node:events'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import zlib from 'node:zlib'
import {
    isExpired,
    parseSetCookie,
    serializeSetCookie,
    SESSION_COOKIE,
    stripCookie
} from './cookies.js'
import { HttpError } from './http-util.js'
import { clientFor, tlsOptions } from './upstream.js'
import { TEST_APP_NAME_HEADER } from './testapp.js'

const HOP_BY_HOP = new Set([
    'connection',
    'keep-alive',
    'proxy-authenticate',
    'proxy-authorization',
    'proxy-connection',
    'te',
    'trailer',
    'transfer-encoding',
    'upgrade'
])

const DECODERS = {
    gzip: promisify(zlib.gunzip),
    deflate: promisify(zlib.inflate),
    br: promisify(zlib.brotliDecompress)
}

function fabTag(session) {
    const position = session.fab_edge
        ? ` data-edge="${session.fab_edge}" data-ratio="${session.fab_ratio}"`
        : ''
    return Buffer.from(`<script src="/__gw/fab.js"${position}></script>`)
}

const MANIFEST_TAG = Buffer.from(
    '<link rel="manifest" href="/__gw/manifest.webmanifest">'
)

function upstreamHeaders(req, app, secureGateway) {
    const headers = {}
    for (const [key, value] of Object.entries(req.headers)) {
        if (!HOP_BY_HOP.has(key)) {
            headers[key] = value
        }
    }
    const cookie = stripCookie(req.headers.cookie, SESSION_COOKIE)
    if (cookie) {
        headers.cookie = cookie
    } else {
        delete headers.cookie
    }
    delete headers[TEST_APP_NAME_HEADER]
    if (app.builtin) {
        headers[TEST_APP_NAME_HEADER] = encodeURIComponent(app.name)
    }
    if (headers['accept-encoding']) {
        headers['accept-encoding'] = headers['accept-encoding']
            .split(',')
            .map(token => token.trim())
            .filter(token => token.split(';')[0] in DECODERS)
            .join(', ')
    }
    const forwardedFor = req.headers['x-forwarded-for']
    const remote = req.socket.remoteAddress
    headers['x-forwarded-for'] = forwardedFor
        ? `${forwardedFor}, ${remote}`
        : remote
    headers['x-forwarded-proto'] = secureGateway ? 'https' : 'http'
    return headers
}

function requestOptions(app, req, headers) {
    return {
        protocol: app.url.protocol,
        hostname: app.url.hostname,
        port: app.url.port,
        method: req.method,
        path: req.url,
        headers,
        ...tlsOptions(app.url)
    }
}

function rewriteLocation(location, app) {
    const url = new URL(location, app.url)
    if (url.origin !== app.url.origin) {
        return location
    }
    return `${url.pathname}${url.search}${url.hash}`
}

function shouldInject(req, upRes) {
    const type = upRes.headers['content-type'] ?? ''
    const dest = req.headers['sec-fetch-dest']
    const encoding = upRes.headers['content-encoding']
    return (
        req.method === 'GET' &&
        upRes.statusCode === 200 &&
        type.startsWith('text/html') &&
        (!dest || dest === 'document') &&
        (!encoding || encoding in DECODERS)
    )
}

function injectFab(body, tag) {
    const at = body.toString('latin1').toLowerCase().lastIndexOf('</body>')
    if (at < 0) {
        return Buffer.concat([body, tag])
    }
    return Buffer.concat([body.subarray(0, at), tag, body.subarray(at)])
}

// The manifest makes the page installable as a PWA; an app that ships its own keeps it.
function injectManifest(body) {
    const text = body.toString('latin1')
    if (/rel\s*=\s*["']?manifest/i.test(text)) {
        return body
    }
    const lower = text.toLowerCase()
    const head = lower.indexOf('</head>')
    if (head >= 0) {
        return Buffer.concat([body.subarray(0, head), MANIFEST_TAG, body.subarray(head)])
    }
    const bodyEnd = lower.lastIndexOf('</body>')
    if (bodyEnd < 0) {
        return Buffer.concat([body, MANIFEST_TAG])
    }
    return Buffer.concat([
        body.subarray(0, bodyEnd),
        MANIFEST_TAG,
        body.subarray(bodyEnd)
    ])
}

async function readAll(stream) {
    const chunks = []
    for await (const chunk of stream) {
        chunks.push(chunk)
    }
    return Buffer.concat(chunks)
}

function waitForUpgrade(upstream) {
    return new Promise((resolve, reject) => {
        upstream.once('upgrade', (res, socket, head) =>
            resolve({ res, socket, head })
        )
        upstream.once('response', res => resolve({ res }))
        upstream.once('error', reject)
    })
}

export function createProxy({ db, secureGateway }) {
    function rewriteSetCookies(list, req, session) {
        const now = Date.now()
        const requestPath = new URL(req.url, 'http://gateway').pathname
        return list.map(raw => {
            const cookie = parseSetCookie(raw, requestPath, now)
            if (isExpired(cookie, now)) {
                db.deleteCookie(
                    session.user_id,
                    session.app_id,
                    cookie.name,
                    cookie.path
                )
            } else {
                db.upsertCookie(session.user_id, session.app_id, cookie)
            }
            return serializeSetCookie(cookie, secureGateway, now)
        })
    }

    function responseHeaders(upRes, req, session, app) {
        const headers = {}
        for (const [key, value] of Object.entries(upRes.headers)) {
            if (!HOP_BY_HOP.has(key)) {
                headers[key] = value
            }
        }
        if (headers['set-cookie']) {
            headers['set-cookie'] = rewriteSetCookies(
                headers['set-cookie'],
                req,
                session
            )
        }
        if (headers.location) {
            headers.location = rewriteLocation(headers.location, app)
        }
        return headers
    }

    async function forward(req, res, session, app) {
        const upstream = clientFor(app.url).request(
            requestOptions(app, req, upstreamHeaders(req, app, secureGateway))
        )
        let upRes
        try {
            ;[[upRes]] = await Promise.all([
                once(upstream, 'response'),
                pipeline(req, upstream)
            ])
        } catch (err) {
            throw new HttpError(502, `${app.name} is unreachable: ${err.message}`)
        }
        const headers = responseHeaders(upRes, req, session, app)
        if (!shouldInject(req, upRes)) {
            res.writeHead(upRes.statusCode, upRes.statusMessage, headers)
            await pipeline(upRes, res)
            return
        }
        const encoding = headers['content-encoding']
        const raw = await readAll(upRes)
        const body = injectManifest(
            injectFab(
                encoding ? await DECODERS[encoding](raw) : raw,
                fabTag(session)
            )
        )
        delete headers['content-encoding']
        headers['content-length'] = body.length
        res.writeHead(upRes.statusCode, upRes.statusMessage, headers)
        res.end(body)
    }

    async function upgrade(req, socket, head, session, app) {
        const headers = upstreamHeaders(req, app, secureGateway)
        headers.connection = 'Upgrade'
        headers.upgrade = req.headers.upgrade
        const upstream = clientFor(app.url).request(
            requestOptions(app, req, headers)
        )
        upstream.end()
        const result = await waitForUpgrade(upstream)
        if (!result.socket) {
            result.res.resume()
            socket.end(
                `HTTP/1.1 ${result.res.statusCode} ${result.res.statusMessage}\r\n\r\n`
            )
            return
        }
        const lines = ['HTTP/1.1 101 Switching Protocols']
        const raw = result.res.rawHeaders
        for (let i = 0; i < raw.length; i += 2) {
            const value =
                raw[i].toLowerCase() === 'set-cookie'
                    ? rewriteSetCookies([raw[i + 1]], req, session)[0]
                    : raw[i + 1]
            lines.push(`${raw[i]}: ${value}`)
        }
        socket.write(`${lines.join('\r\n')}\r\n\r\n`)
        if (result.head.length) {
            socket.write(result.head)
        }
        if (head.length) {
            result.socket.write(head)
        }
        await Promise.all([
            pipeline(socket, result.socket),
            pipeline(result.socket, socket)
        ])
    }

    return { forward, upgrade }
}
