import { api } from './api.js'
import { formatAgo, formatSize } from './format.js'
import { decode, gunzip } from './storage.js'
import { preview, schemaText, setSection, storeBlock, table, truncate } from './view.js'

const $ = id => document.getElementById(id)
const EMPTY_SNAPSHOT = { local: [], session: [], indexedDb: [], caches: [] }
const TEXT_TYPE = /^(text\/|application\/(json|javascript|xml))/

function cookieFlags(cookie) {
    const flags = []
    if (cookie.httpOnly) {
        flags.push('HttpOnly')
    }
    if (cookie.secure) {
        flags.push('Secure')
    }
    if (cookie.sameSite) {
        flags.push(`SameSite=${cookie.sameSite}`)
    }
    return flags.join(' ') || '—'
}

function renderCookies(cookies) {
    const rows = cookies.map(c => [
        c.name,
        truncate(c.value),
        c.path,
        c.expires === null ? 'End of session' : new Date(c.expires).toLocaleString(),
        cookieFlags(c)
    ])
    setSection('cookies', rows.length, table(['Name', 'Value', 'Path', 'Expires', 'Flags'], rows))
}

function renderWebStorage(id, entries) {
    setSection(id, entries.length, table(['Key', 'Value'], entries.map(([k, v]) => [k, truncate(v)])))
}

function renderIndexedDb(databases) {
    const blocks = []
    let records = 0
    for (const database of databases) {
        for (const store of database.stores) {
            records += store.records.length
            blocks.push(
                storeBlock(
                    `${database.name} (v${database.version}) / ${store.name}`,
                    schemaText(store),
                    store.records.map(record => [preview(decode(record.k)), preview(decode(record.v))])
                )
            )
        }
    }
    setSection('idb', `${databases.length} database(s), ${records} record(s)`, ...blocks)
}

function bodyPreview(entry) {
    const bytes = Uint8Array.from(atob(entry.body), char => char.charCodeAt(0))
    const type = new Headers(entry.headers).get('content-type') ?? ''
    return TEXT_TYPE.test(type) ? truncate(new TextDecoder().decode(bytes)) : `${bytes.length} B`
}

function renderCaches(list) {
    const rows = []
    for (const { name, entries } of list) {
        for (const entry of entries) {
            const type = new Headers(entry.headers).get('content-type') ?? ''
            rows.push([name, entry.url, `${entry.status} ${type}`, bodyPreview(entry)])
        }
    }
    setSection('cache', rows.length, table(['Cache', 'URL', 'Response', 'Body'], rows))
}

async function load() {
    const appId = new URLSearchParams(location.search).get('app')
    const state = await (await api('GET', '/session')).json()
    const app = state.apps.find(a => a.id === appId)
    if (!app) {
        throw new Error('This app does not exist')
    }
    $('title').textContent = app.name
    document.title = `${app.name} · Saved data · onegate`
    $('summary').textContent = app.lastUsed
        ? `Your browser data for this app, saved ${formatAgo(app.lastUsed)} (${formatSize(app.snapshotSize)} compressed).`
        : 'Nothing saved for this app yet.'
    renderCookies(await (await api('GET', `/snapshots/${app.id}/cookies`)).json())
    const res = await api('GET', `/snapshots/${app.id}`)
    const snapshot = res.status === 200 ? JSON.parse(await gunzip(await res.blob())) : EMPTY_SNAPSHOT
    renderWebStorage('local', snapshot.local)
    renderWebStorage('session', snapshot.session)
    renderIndexedDb(snapshot.indexedDb)
    renderCaches(snapshot.caches)
}

window.addEventListener('unhandledrejection', event => {
    $('error').textContent = event.reason?.message ?? String(event.reason)
    $('error').hidden = false
})

load()
