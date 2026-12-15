import { preview, schemaText, setSection, storeBlock, table, truncate } from '/__gw/view.js'

const $ = id => document.getElementById(id)
const IDB_NAME = 'testapp'
const IDB_STORE = 'items'
const CACHE_NAME = 'testapp'

async function request(method, url, body) {
    const res = await fetch(url, {
        method,
        headers: body ? { 'content-type': 'application/json' } : {},
        body: body ? JSON.stringify(body) : undefined
    })
    if (!res.ok) {
        const data = await res.json()
        throw new Error(data.error)
    }
    return res
}

function idbRequest(req) {
    return new Promise((resolve, reject) => {
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => reject(req.error)
    })
}

function idbTransaction(tx) {
    return new Promise((resolve, reject) => {
        tx.oncomplete = () => resolve()
        tx.onerror = () => reject(tx.error)
        tx.onabort = () => reject(tx.error)
    })
}

function documentCookies() {
    return new Map(
        document.cookie
            .split(';')
            .filter(part => part.includes('='))
            .map(part => {
                const eq = part.indexOf('=')
                return [part.slice(0, eq).trim(), part.slice(eq + 1).trim()]
            })
    )
}

async function renderCookies() {
    const cookiePath = $('cookie-path').elements.path.value || '/'
    const base = cookiePath.endsWith('/') ? cookiePath : `${cookiePath}/`
    const res = await request('GET', `${base}cookies.json`)
    const server = await res.json()
    const js = documentCookies()
    const rows = server.map(c => [c.name, truncate(c.value), js.has(c.name) ? 'yes' : 'no'])
    for (const [name, value] of js) {
        if (!server.some(c => c.name === name)) {
            rows.push([name, truncate(value), 'yes (not sent to this path)'])
        }
    }
    setSection(
        'cookies',
        rows.length,
        table([`Name (sent to ${base})`, 'Value', 'Visible to JS on this page'], rows)
    )
}

function renderWebStorage(id, storage) {
    const rows = Object.entries(storage).map(([k, v]) => [k, truncate(v)])
    setSection(id, rows.length, table(['Key', 'Value'], rows))
}

async function readDatabase(name) {
    const db = await idbRequest(indexedDB.open(name))
    const storeNames = [...db.objectStoreNames]
    const stores = []
    if (storeNames.length) {
        const tx = db.transaction(storeNames, 'readonly')
        const done = idbTransaction(tx)
        for (const storeName of storeNames) {
            const store = tx.objectStore(storeName)
            stores.push({
                name: storeName,
                keyPath: store.keyPath,
                autoIncrement: store.autoIncrement,
                indexes: [...store.indexNames].map(indexName => {
                    const index = store.index(indexName)
                    return {
                        name: indexName,
                        keyPath: index.keyPath,
                        unique: index.unique,
                        multiEntry: index.multiEntry
                    }
                }),
                keys: idbRequest(store.getAllKeys()),
                values: idbRequest(store.getAll())
            })
        }
        for (const store of stores) {
            store.keys = await store.keys
            store.values = await store.values
        }
        await done
    }
    const version = db.version
    db.close()
    return { name, version, stores }
}

async function renderIndexedDb() {
    const databases = await indexedDB.databases()
    const blocks = []
    let records = 0
    for (const info of databases) {
        const database = await readDatabase(info.name)
        for (const store of database.stores) {
            records += store.keys.length
            blocks.push(
                storeBlock(
                    `${database.name} (v${database.version}) / ${store.name}`,
                    schemaText(store),
                    store.keys.map((key, i) => [preview(key), preview(store.values[i])])
                )
            )
        }
    }
    setSection('idb', `${databases.length} database(s), ${records} record(s)`, ...blocks)
}

async function renderCaches() {
    if (!globalThis.caches) {
        const p = document.createElement('p')
        p.className = 'empty'
        p.textContent = 'Not available: Cache Storage needs HTTPS or localhost'
        setSection('cache', 0, p)
        return
    }
    const rows = []
    for (const name of await caches.keys()) {
        const cache = await caches.open(name)
        for (const req of await cache.keys()) {
            const res = await cache.match(req)
            const body = res.type === 'opaque' ? '(opaque)' : truncate(await res.clone().text())
            rows.push([name, req.url, `${res.status} ${res.headers.get('content-type') ?? ''}`, body])
        }
    }
    setSection('cache', rows.length, table(['Cache', 'URL', 'Response', 'Body'], rows))
}

async function render() {
    $('error').hidden = true
    renderWebStorage('local', localStorage)
    renderWebStorage('session', sessionStorage)
    await renderCookies()
    await renderIndexedDb()
    await renderCaches()
}

function openTestDb() {
    return new Promise((resolve, reject) => {
        const req = indexedDB.open(IDB_NAME, 1)
        req.onupgradeneeded = () => {
            const store = req.result.createObjectStore(IDB_STORE, { keyPath: 'id', autoIncrement: true })
            store.createIndex('byKey', 'key')
        }
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => reject(req.error)
    })
}

async function addRecord(record) {
    const db = await openTestDb()
    const tx = db.transaction(IDB_STORE, 'readwrite')
    tx.objectStore(IDB_STORE).put(record)
    await idbTransaction(tx)
    db.close()
}

async function addCacheEntry(key, value) {
    if (!globalThis.caches) {
        // Without a secure context the browser has no Cache Storage; the entry is skipped,
        // the other kinds of data still go in.
        console.warn('Cache Storage needs HTTPS or localhost, so the entry was not added')
        return false
    }
    const cache = await caches.open(CACHE_NAME)
    await cache.put(
        `/cached/${encodeURIComponent(key)}`,
        new Response(value, { headers: { 'content-type': 'text/plain' } })
    )
    return true
}

async function add(kind, key, value, cookiePath) {
    if (kind === 'local') {
        localStorage.setItem(key, value)
    } else if (kind === 'session') {
        sessionStorage.setItem(key, value)
    } else if (kind === 'cookie') {
        document.cookie = `${key}=${value}; Path=${cookiePath}; Max-Age=31536000; SameSite=Lax`
    } else if (kind === 'httponly') {
        await request('POST', '/api/cookies', { name: key, value, path: cookiePath })
    } else if (kind === 'idb') {
        await addRecord({ key, value, createdAt: new Date() })
    } else if (kind === 'cache') {
        await addCacheEntry(key, value)
    }
}

async function addSample() {
    const stamp = new Date().toISOString().slice(11, 19).replaceAll(':', '')
    localStorage.setItem(`sample-${stamp}`, 'local value')
    sessionStorage.setItem(`sample-${stamp}`, 'session value')
    document.cookie = `js_sample=${stamp}; Path=/; Max-Age=31536000; SameSite=Lax`
    await request('POST', '/api/cookies', { name: 'http_sample', value: stamp, path: '/' })
    await request('POST', '/api/cookies', { name: 'deep_sample', value: stamp, path: '/deep' })
    await addRecord({
        key: `sample-${stamp}`,
        text: 'hello',
        createdAt: new Date(),
        blob: new Blob([`blob ${stamp}`], { type: 'text/plain' }),
        bytes: new Uint8Array([1, 2, 3, 4]),
        big: 2n ** 64n,
        tags: new Set(['a', 'b']),
        meta: new Map([['stamp', stamp]])
    })
    await addCacheEntry(`sample-${stamp}`, `cached ${stamp}`)
}

function syncPathField() {
    const kind = $('add').elements.kind.value
    $('add').elements.path.disabled = kind !== 'cookie' && kind !== 'httponly'
}

async function submitAdd() {
    const { kind, key, value, path } = $('add').elements
    await add(kind.value, key.value, value.value, path.value || '/')
    key.value = ''
    value.value = ''
    await render()
}

async function submitSample() {
    await addSample()
    await render()
}

window.addEventListener('unhandledrejection', event => {
    $('error').textContent = event.reason?.message ?? String(event.reason)
    $('error').hidden = false
})

$('add').elements.kind.addEventListener('change', syncPathField)
$('add').addEventListener('submit', event => {
    event.preventDefault()
    submitAdd()
})
$('cookie-path').addEventListener('submit', event => {
    event.preventDefault()
    render()
})
$('sample').addEventListener('click', () => submitSample())
$('refresh').addEventListener('click', () => render())

render()
