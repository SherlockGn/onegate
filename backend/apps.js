import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { BUILTIN_TEST_APP } from './config.js'
import { HttpError } from './http-util.js'
import { clientFor, tlsOptions } from './upstream.js'

const STATUS_TIMEOUT_MS = 2500

function newAppId() {
    return randomBytes(4).toString('hex')
}

function cleanName(name) {
    const text = String(name ?? '').trim()
    if (!text) {
        throw new HttpError(400, 'Name must not be empty')
    }
    return text
}

function cleanTarget(target) {
    const text = String(target ?? '').trim()
    if (text === BUILTIN_TEST_APP) {
        return text
    }
    if (!URL.canParse(text) || !['http:', 'https:'].includes(new URL(text).protocol)) {
        throw new HttpError(400, `Target must be an http(s) URL or ${BUILTIN_TEST_APP}`)
    }
    return text
}

export function createApps({ db, testAppUrl }) {
    function resolve(row) {
        if (!row) {
            return undefined
        }
        const builtin = row.target === BUILTIN_TEST_APP
        const url = builtin ? testAppUrl : new URL(row.target)
        return {
            id: row.id,
            name: row.name,
            target: row.target,
            builtin,
            url,
            startPath: builtin ? '/' : `${url.pathname}${url.search}`
        }
    }

    async function isOnline(app) {
        if (app.builtin) {
            return true
        }
        const req = clientFor(app.url).request(app.url, {
            method: 'HEAD',
            signal: AbortSignal.timeout(STATUS_TIMEOUT_MS),
            ...tlsOptions(app.url)
        })
        req.end()
        try {
            const [res] = await once(req, 'response')
            res.resume()
            return true
        } catch {
            return false
        }
    }

    function existing(id) {
        const app = resolve(db.appById(id))
        if (!app) {
            throw new HttpError(404, `Unknown app "${id}"`)
        }
        return app
    }

    return {
        get: id => resolve(db.appById(id)),
        existing,
        list: () => db.listApps().map(resolve),
        statusList: async () => {
            const list = db.listApps().map(resolve)
            const online = await Promise.all(list.map(isOnline))
            return list.map((app, i) => ({ id: app.id, online: online[i] }))
        },
        add({ name, target }) {
            const cleanedName = cleanName(name)
            const cleanedTarget = cleanTarget(target)
            let id = newAppId()
            while (db.appById(id)) {
                id = newAppId()
            }
            db.insertApp(id, cleanedName, cleanedTarget)
            return id
        },
        update(id, { name, target }) {
            existing(id)
            db.updateApp(id, cleanName(name), cleanTarget(target))
        },
        remove(id) {
            existing(id)
            db.deleteApp(id)
        }
    }
}
