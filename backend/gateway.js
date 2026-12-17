import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { hashPassword, newToken, verifyPassword } from './auth.js'
import { rootDir } from './config.js'
import {
    expireCookie,
    parseCookieHeader,
    serializeSetCookie,
    SESSION_COOKIE,
    sessionCookie
} from './cookies.js'
import {
    HttpError,
    isSecureRequest,
    readBody,
    readJson,
    redirect,
    sendEmpty,
    sendJson
} from './http-util.js'
import { networkInfo } from './network.js'

const UI_DIR = path.join(rootDir, 'ui')
const RESUME_TTL_MS = 60 * 1000

const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.webmanifest': 'application/manifest+json'
}

async function sendFile(res, file) {
    const body = await readFile(path.join(UI_DIR, file))
    res.writeHead(200, {
        'content-type': MIME[path.extname(file)],
        'content-length': body.length,
        'cache-control': 'no-cache'
    })
    res.end(body)
}

function requireSession(session) {
    if (!session) {
        throw new HttpError(401, 'Not logged in')
    }
}

const SESSION_PAGES = {
    '/__gw/manage': 'manage.html',
    '/__gw/data': 'data.html'
}
const FAB_EDGES = new Set(['left', 'right', 'top', 'bottom'])
// The activity log is paged in the manage page.
const ACTIVITY_PER_PAGE = 20

export async function createGateway({ config, db, apps, runtime }) {
    const assets = new Set(
        (await readdir(UI_DIR)).filter(
            file => path.extname(file) in MIME && !file.endsWith('.html')
        )
    )
    const resumeTokens = new Map()
    // The session cookie is only marked Secure when HTTPS is the only instance.
    const httpsOnly = config.https.enabled && !config.http.enabled

    function issueResumeToken(sessionId) {
        const now = Date.now()
        for (const [token, entry] of resumeTokens) {
            if (entry.expires <= now) {
                resumeTokens.delete(token)
            }
        }
        const token = newToken()
        resumeTokens.set(token, { sessionId, expires: now + RESUME_TTL_MS })
        return token
    }

    function mergeCookieHeader(req, session) {
        const sent = new Map(
            parseCookieHeader(req.headers.cookie)
                .filter(c => c.name !== SESSION_COOKIE)
                .map(c => [c.name, c.value])
        )
        const rootLedger = db
            .cookiesFor(session.user_id, session.app_id)
            .filter(c => c.path === '/')
        for (const cookie of rootLedger) {
            if (sent.has(cookie.name)) {
                db.updateCookieValue(
                    session.user_id,
                    session.app_id,
                    cookie.name,
                    '/',
                    sent.get(cookie.name)
                )
                sent.delete(cookie.name)
            } else {
                db.deleteCookie(session.user_id, session.app_id, cookie.name, '/')
            }
        }
        for (const [name, value] of sent) {
            db.upsertCookie(session.user_id, session.app_id, {
                name,
                value,
                path: '/',
                expires: null,
                httpOnly: false,
                secure: false,
                sameSite: null
            })
        }
    }

    function record(req, userName, action, detail) {
        db.addActivity({ userName, action, detail, ip: req.socket.remoteAddress })
    }

    const routes = {
        'GET /__gw/api/session': async (req, res, session) => {
            requireSession(session)
            const snapshots = new Map(
                db.snapshotList(session.user_id).map(s => [s.app_id, s])
            )
            sendJson(res, 200, {
                user: session.user_name,
                appId: session.app_id,
                apps: apps.list().map(app => ({
                    id: app.id,
                    name: app.name,
                    startPath: app.startPath,
                    snapshotSize: snapshots.get(app.id)?.size ?? 0,
                    lastUsed: snapshots.get(app.id)?.updated_at ?? null
                }))
            })
        },

        'GET /__gw/api/network': async (req, res, session) => {
            requireSession(session)
            sendJson(res, 200, networkInfo(req, runtime))
        },

        'POST /__gw/api/session': async (req, res) => {
            const { name, password } = await readJson(req)
            const user = db.userByName(String(name ?? ''))
            if (!user || !(await verifyPassword(String(password ?? ''), user.password_hash))) {
                record(req, String(name ?? ''), 'Login failed')
                throw new HttpError(401, 'Wrong user name or password')
            }
            const id = newToken()
            db.insertSession(id, user.id, req.headers['user-agent'] ?? null)
            record(req, user.name, 'Logged in')
            sendEmpty(res, { 'set-cookie': sessionCookie(id, httpsOnly) })
        },

        'DELETE /__gw/api/session': async (req, res, session) => {
            requireSession(session)
            if (session.app_id) {
                throw new HttpError(409, 'Back up the current app before logging out')
            }
            db.deleteSession(session.id)
            record(req, session.user_name, 'Logged out')
            sendEmpty(res, { 'set-cookie': expireCookie(SESSION_COOKIE, '/') })
        },

        'PUT /__gw/api/session/fab': async (req, res, session) => {
            requireSession(session)
            const { edge, ratio } = await readJson(req)
            if (!FAB_EDGES.has(edge) || typeof ratio !== 'number' || !(ratio >= 0 && ratio <= 1)) {
                throw new HttpError(400, 'Invalid button position')
            }
            db.setFabPosition(session.id, edge, ratio)
            sendEmpty(res)
        },

        'POST /__gw/api/session/resume': async (req, res) => {
            const { resumeToken } = await readJson(req)
            const entry = resumeTokens.get(resumeToken)
            resumeTokens.delete(resumeToken)
            if (!entry || entry.expires <= Date.now() || !db.sessionById(entry.sessionId)) {
                throw new HttpError(401, 'Resume token is invalid or expired')
            }
            sendEmpty(res, {
                'set-cookie': sessionCookie(entry.sessionId, httpsOnly)
            })
        },

        'PUT /__gw/api/session/app': async (req, res, session) => {
            requireSession(session)
            const { appId } = await readJson(req)
            const app = apps.existing(appId)
            const now = Date.now()
            const cookies = db.cookiesFor(session.user_id, app.id).map(c =>
                serializeSetCookie(
                    {
                        name: c.name,
                        value: c.value,
                        path: c.path,
                        expires: c.expires,
                        httpOnly: c.http_only === 1,
                        secure: c.secure === 1,
                        sameSite: c.same_site
                    },
                    isSecureRequest(req),
                    now
                )
            )
            db.setSessionApp(session.id, app.id)
            record(req, session.user_name, 'Opened app', app.name)
            sendEmpty(res, { 'set-cookie': cookies })
        },

        'DELETE /__gw/api/session/app': async (req, res, session) => {
            requireSession(session)
            const expiring = new Map()
            if (session.app_id) {
                for (const c of db.cookiesFor(session.user_id, session.app_id)) {
                    expiring.set(`${c.name};${c.path}`, expireCookie(c.name, c.path))
                }
            }
            for (const c of parseCookieHeader(req.headers.cookie)) {
                if (c.name !== SESSION_COOKIE) {
                    expiring.set(`${c.name};/`, expireCookie(c.name, '/'))
                }
            }
            db.setSessionApp(session.id, null)
            sendJson(
                res,
                200,
                { resumeToken: issueResumeToken(session.id) },
                {
                    'set-cookie': [...expiring.values()],
                    'clear-site-data': '"cookies"'
                }
            )
        }
    }

    function cleanPassword(password) {
        const text = String(password ?? '')
        if (!text) {
            throw new HttpError(400, 'Password must not be empty')
        }
        return text
    }

    function existingUser(id) {
        const user = db.userById(Number(id))
        if (!user) {
            throw new HttpError(404, 'Unknown user')
        }
        return user
    }

    const manageRoutes = [
        [
            'GET',
            /^\/__gw\/api\/snapshots\/([a-z0-9-]+)\/cookies$/,
            async (req, res, session, appId) => {
                const app = apps.existing(appId)
                sendJson(
                    res,
                    200,
                    db.cookiesFor(session.user_id, app.id).map(c => ({
                        name: c.name,
                        value: c.value,
                        path: c.path,
                        expires: c.expires,
                        httpOnly: c.http_only === 1,
                        secure: c.secure === 1,
                        sameSite: c.same_site
                    }))
                )
            }
        ],
        [
            'GET',
            /^\/__gw\/api\/apps\/status$/,
            async (req, res) => {
                sendJson(res, 200, await apps.statusList())
            }
        ],
        [
            'GET',
            /^\/__gw\/api\/sessions$/,
            async (req, res, session) => {
                sendJson(
                    res,
                    200,
                    db.listSessions().map(s => ({
                        handle: s.handle,
                        user: s.user_name,
                        userAgent: s.user_agent,
                        createdAt: s.created_at,
                        lastSeen: s.last_seen,
                        app: s.app_id ? (apps.get(s.app_id)?.name ?? null) : null,
                        current: s.handle === session.handle
                    }))
                )
            }
        ],
        [
            'DELETE',
            /^\/__gw\/api\/sessions\/(\d+)$/,
            async (req, res, session, handle) => {
                const target = db.sessionByHandle(Number(handle))
                if (!target) {
                    throw new HttpError(404, 'Unknown session')
                }
                if (target.id === session.id) {
                    throw new HttpError(409, 'Use Log out to end your own session')
                }
                db.deleteSession(target.id)
                record(req, session.user_name, 'Signed out a session', `of ${target.user_name}`)
                sendEmpty(res)
            }
        ],
        [
            'GET',
            /^\/__gw\/api\/activity$/,
            async (req, res, session) => {
                const query = new URL(req.url, 'http://gateway').searchParams
                const type = query.get('type')?.trim() || null
                const asked = Number.parseInt(query.get('page') ?? '1', 10)
                const total = db.countActivity(type)
                const pages = Math.max(1, Math.ceil(total / ACTIVITY_PER_PAGE))
                const page = Math.min(
                    Math.max(1, Number.isFinite(asked) ? asked : 1),
                    pages
                )
                const items = db.listActivity(
                    ACTIVITY_PER_PAGE,
                    (page - 1) * ACTIVITY_PER_PAGE,
                    type
                )
                sendJson(res, 200, {
                    items: items.map(a => ({
                        at: a.at,
                        user: a.user_name,
                        action: a.action,
                        detail: a.detail,
                        ip: a.ip
                    })),
                    total,
                    page,
                    pages,
                    perPage: ACTIVITY_PER_PAGE,
                    types: db.listActivityTypes()
                })
            }
        ],
        [
            'GET',
            /^\/__gw\/api\/apps$/,
            async (req, res) => {
                sendJson(
                    res,
                    200,
                    apps.list().map(app => ({ id: app.id, name: app.name, target: app.target }))
                )
            }
        ],
        [
            'POST',
            /^\/__gw\/api\/apps$/,
            async (req, res, session) => {
                const id = apps.add(await readJson(req))
                record(req, session.user_name, 'Added app', apps.get(id).name)
                sendJson(res, 201, { id })
            }
        ],
        [
            'PUT',
            /^\/__gw\/api\/apps\/([^/]+)$/,
            async (req, res, session, id) => {
                apps.update(id, await readJson(req))
                record(req, session.user_name, 'Changed app', apps.get(id).name)
                sendEmpty(res)
            }
        ],
        [
            'DELETE',
            /^\/__gw\/api\/apps\/([^/]+)$/,
            async (req, res, session, id) => {
                const name = apps.existing(id).name
                apps.remove(id)
                record(req, session.user_name, 'Deleted app', name)
                sendEmpty(res)
            }
        ],
        [
            'GET',
            /^\/__gw\/api\/users$/,
            async (req, res, session) => {
                sendJson(
                    res,
                    200,
                    db.listUsers().map(user => ({
                        id: user.id,
                        name: user.name,
                        createdAt: user.created_at,
                        self: user.id === session.user_id
                    }))
                )
            }
        ],
        [
            'POST',
            /^\/__gw\/api\/users$/,
            async (req, res, session) => {
                const { name, password } = await readJson(req)
                const userName = String(name ?? '').trim()
                if (!userName) {
                    throw new HttpError(400, 'Name must not be empty')
                }
                if (db.userByName(userName)) {
                    throw new HttpError(409, `User "${userName}" already exists`)
                }
                db.insertUser(userName, await hashPassword(cleanPassword(password)))
                record(req, session.user_name, 'Added user', userName)
                sendEmpty(res)
            }
        ],
        [
            'PUT',
            /^\/__gw\/api\/users\/(\d+)$/,
            async (req, res, session, id) => {
                const user = existingUser(id)
                const { password } = await readJson(req)
                db.updatePassword(user.id, await hashPassword(cleanPassword(password)))
                record(req, session.user_name, 'Changed password', `of ${user.name}`)
                sendEmpty(res)
            }
        ],
        [
            'DELETE',
            /^\/__gw\/api\/users\/(\d+)$/,
            async (req, res, session, id) => {
                const user = existingUser(id)
                if (user.id === session.user_id) {
                    throw new HttpError(409, 'You cannot delete your own account')
                }
                db.deleteUser(user.id)
                record(req, session.user_name, 'Deleted user', user.name)
                sendEmpty(res)
            }
        ]
    ]

    async function snapshotRoute(req, res, session, appId) {
        requireSession(session)
        const app = apps.existing(appId)
        if (req.method === 'GET') {
            const data = db.snapshotFor(session.user_id, app.id)
            if (!data) {
                sendEmpty(res)
                return
            }
            res.writeHead(200, {
                'content-type': 'application/octet-stream',
                'content-length': data.length,
                'cache-control': 'no-store'
            })
            res.end(data)
            return
        }
        if (req.method === 'PUT') {
            if (session.app_id !== app.id) {
                throw new HttpError(409, `${app.name} is not the app in this browser`)
            }
            const data = await readBody(req, config.maxSnapshotBytes)
            db.upsertSnapshot(session.user_id, app.id, data)
            mergeCookieHeader(req, session)
            sendEmpty(res)
            return
        }
        if (req.method === 'DELETE') {
            if (session.app_id === app.id) {
                throw new HttpError(409, `${app.name} is open in this browser`)
            }
            db.resetAppState(session.user_id, app.id)
            record(req, session.user_name, 'Reset app', app.name)
            sendEmpty(res)
            return
        }
        throw new HttpError(405, 'Method not allowed')
    }

    return async function handle(req, res, url, session) {
        const { pathname } = url
        if (pathname === '/__gw') {
            redirect(res, '/__gw/')
            return
        }
        if (pathname === '/' || pathname === '/__gw/') {
            if (!session) {
                redirect(res, '/__gw/login')
                return
            }
            await sendFile(res, 'index.html')
            return
        }
        if (pathname in SESSION_PAGES) {
            if (!session) {
                redirect(res, '/__gw/login')
                return
            }
            await sendFile(res, SESSION_PAGES[pathname])
            return
        }
        if (pathname === '/__gw/login') {
            if (session) {
                redirect(res, '/__gw/')
                return
            }
            await sendFile(res, 'login.html')
            return
        }
        const route = routes[`${req.method} ${pathname}`]
        if (route) {
            await route(req, res, session)
            return
        }
        for (const [method, pattern, handler] of manageRoutes) {
            const match = req.method === method && pathname.match(pattern)
            if (match) {
                requireSession(session)
                await handler(req, res, session, ...match.slice(1))
                return
            }
        }
        const snapshot = pathname.match(/^\/__gw\/api\/snapshots\/([a-z0-9-]+)$/)
        if (snapshot) {
            await snapshotRoute(req, res, session, snapshot[1])
            return
        }
        const file = pathname.slice('/__gw/'.length)
        if (req.method === 'GET' && assets.has(file)) {
            await sendFile(res, file)
            return
        }
        throw new HttpError(404, 'Not found')
    }
}
