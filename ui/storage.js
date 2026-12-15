const TYPED_ARRAYS = [
    'Int8Array',
    'Uint8Array',
    'Uint8ClampedArray',
    'Int16Array',
    'Uint16Array',
    'Int32Array',
    'Uint32Array',
    'Float16Array',
    'Float32Array',
    'Float64Array',
    'BigInt64Array',
    'BigUint64Array'
].filter(name => name in globalThis)

const NULL_BODY_STATUS = new Set([101, 103, 204, 205, 304])

class Unsupported extends Error {}

function bytesToBase64(bytes) {
    let text = ''
    for (let i = 0; i < bytes.length; i += 0x8000) {
        text += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
    }
    return btoa(text)
}

function base64ToBytes(base64) {
    const text = atob(base64)
    const bytes = new Uint8Array(text.length)
    for (let i = 0; i < text.length; i++) {
        bytes[i] = text.charCodeAt(i)
    }
    return bytes
}

function viewBytes(view) {
    return new Uint8Array(view.buffer, view.byteOffset, view.byteLength)
}

async function encode(value, seen = new Set()) {
    if (value === null || typeof value === 'boolean' || typeof value === 'string') {
        return value
    }
    if (typeof value === 'number') {
        return Number.isFinite(value) && !Object.is(value, -0)
            ? value
            : { t: 'n', v: Object.is(value, -0) ? '-0' : String(value) }
    }
    if (value === undefined) {
        return { t: 'u' }
    }
    if (typeof value === 'bigint') {
        return { t: 'bi', v: value.toString() }
    }
    if (typeof value !== 'object') {
        throw new Unsupported(typeof value)
    }
    if (seen.has(value)) {
        throw new Unsupported('circular reference')
    }
    seen.add(value)
    const encoded = await encodeObject(value, seen)
    seen.delete(value)
    return encoded
}

async function encodeObject(value, seen) {
    if (value instanceof Date) {
        return { t: 'd', v: await encode(value.getTime(), seen) }
    }
    if (value instanceof RegExp) {
        return { t: 're', s: value.source, f: value.flags }
    }
    if (value instanceof ArrayBuffer) {
        return { t: 'ab', v: bytesToBase64(new Uint8Array(value)) }
    }
    if (value instanceof DataView) {
        return { t: 'dv', v: bytesToBase64(viewBytes(value)) }
    }
    if (ArrayBuffer.isView(value)) {
        return { t: 'ta', c: value.constructor.name, v: bytesToBase64(viewBytes(value)) }
    }
    if (value instanceof File) {
        const bytes = new Uint8Array(await value.arrayBuffer())
        return {
            t: 'f',
            name: value.name,
            type: value.type,
            lm: value.lastModified,
            v: bytesToBase64(bytes)
        }
    }
    if (value instanceof Blob) {
        const bytes = new Uint8Array(await value.arrayBuffer())
        return { t: 'b', type: value.type, v: bytesToBase64(bytes) }
    }
    if (value instanceof Error) {
        return { t: 'e', name: value.name, message: value.message }
    }
    if (Array.isArray(value)) {
        const items = []
        for (const item of value) {
            items.push(await encode(item, seen))
        }
        return { t: 'a', v: items }
    }
    if (value instanceof Map) {
        const entries = []
        for (const [k, v] of value) {
            entries.push([await encode(k, seen), await encode(v, seen)])
        }
        return { t: 'm', v: entries }
    }
    if (value instanceof Set) {
        const items = []
        for (const item of value) {
            items.push(await encode(item, seen))
        }
        return { t: 's', v: items }
    }
    if (Object.prototype.toString.call(value) === '[object Object]') {
        const fields = {}
        for (const [k, v] of Object.entries(value)) {
            fields[k] = await encode(v, seen)
        }
        return { t: 'o', v: fields }
    }
    throw new Unsupported(Object.prototype.toString.call(value).slice(8, -1))
}

export function decode(value) {
    if (value === null || typeof value !== 'object') {
        return value
    }
    switch (value.t) {
        case 'n':
            return value.v === '-0' ? -0 : Number(value.v)
        case 'u':
            return undefined
        case 'bi':
            return BigInt(value.v)
        case 'd':
            return new Date(decode(value.v))
        case 're':
            return new RegExp(value.s, value.f)
        case 'ab':
            return base64ToBytes(value.v).buffer
        case 'dv':
            return new DataView(base64ToBytes(value.v).buffer)
        case 'ta':
            if (!TYPED_ARRAYS.includes(value.c)) {
                throw new Error(`This browser has no ${value.c}`)
            }
            return new globalThis[value.c](base64ToBytes(value.v).buffer)
        case 'f':
            return new File([base64ToBytes(value.v)], value.name, {
                type: value.type,
                lastModified: value.lm
            })
        case 'b':
            return new Blob([base64ToBytes(value.v)], { type: value.type })
        case 'e':
            return Object.assign(new Error(value.message), { name: value.name })
        case 'a':
            return value.v.map(decode)
        case 'm':
            return new Map(value.v.map(([k, v]) => [decode(k), decode(v)]))
        case 's':
            return new Set(value.v.map(decode))
        case 'o':
            return Object.fromEntries(
                Object.entries(value.v).map(([k, v]) => [k, decode(v)])
            )
    }
    throw new Error(`Snapshot has an unknown value type "${value.t}"`)
}

function requestDone(request) {
    return new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
    })
}

function transactionDone(tx) {
    return new Promise((resolve, reject) => {
        tx.oncomplete = () => resolve()
        tx.onerror = () => reject(tx.error)
        tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'))
    })
}

function blockedError(name) {
    return new Error(
        `IndexedDB "${name}" is open in another tab. Close other tabs of this site, then retry.`
    )
}

function openDatabase(name, version, onUpgrade) {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open(name, version)
        request.onupgradeneeded = () => onUpgrade?.(request.result)
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
        request.onblocked = () => reject(blockedError(name))
    })
}

function deleteDatabase(name) {
    return new Promise((resolve, reject) => {
        const request = indexedDB.deleteDatabase(name)
        request.onsuccess = () => resolve()
        request.onerror = () => reject(request.error)
        request.onblocked = () => reject(blockedError(name))
    })
}

async function listDatabases() {
    return globalThis.indexedDB ? await indexedDB.databases() : []
}

async function exportStore(dbName, raw, skipped) {
    const keys = raw.keys.result
    const values = raw.values.result
    const records = []
    let failed = 0
    let reason = ''
    for (let i = 0; i < keys.length; i++) {
        try {
            records.push({ k: await encode(keys[i]), v: await encode(values[i]) })
        } catch (err) {
            if (!(err instanceof Unsupported)) {
                throw err
            }
            failed++
            reason = err.message
        }
    }
    if (failed) {
        skipped.push(`IndexedDB ${dbName}/${raw.name}: ${failed} record(s) skipped (${reason})`)
    }
    return {
        name: raw.name,
        keyPath: raw.keyPath,
        autoIncrement: raw.autoIncrement,
        indexes: raw.indexes,
        records
    }
}

async function exportIndexedDb(skipped) {
    const databases = []
    for (const info of await listDatabases()) {
        const db = await openDatabase(info.name)
        const storeNames = [...db.objectStoreNames]
        const raws = []
        if (storeNames.length) {
            const tx = db.transaction(storeNames, 'readonly')
            for (const name of storeNames) {
                const store = tx.objectStore(name)
                raws.push({
                    name,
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
                    keys: store.getAllKeys(),
                    values: store.getAll()
                })
            }
            await transactionDone(tx)
        }
        const version = db.version
        db.close()
        const stores = []
        for (const raw of raws) {
            stores.push(await exportStore(info.name, raw, skipped))
        }
        databases.push({ name: info.name, version, stores })
    }
    return databases
}

async function importIndexedDb(databases) {
    for (const database of databases) {
        const db = await openDatabase(database.name, database.version, created => {
            for (const store of database.stores) {
                const options = { autoIncrement: store.autoIncrement }
                if (store.keyPath !== null) {
                    options.keyPath = store.keyPath
                }
                const objectStore = created.createObjectStore(store.name, options)
                for (const index of store.indexes) {
                    objectStore.createIndex(index.name, index.keyPath, {
                        unique: index.unique,
                        multiEntry: index.multiEntry
                    })
                }
            }
        })
        if (database.stores.length) {
            const tx = db.transaction(database.stores.map(s => s.name), 'readwrite')
            for (const store of database.stores) {
                const objectStore = tx.objectStore(store.name)
                for (const record of store.records) {
                    if (store.keyPath === null) {
                        objectStore.put(decode(record.v), decode(record.k))
                    } else {
                        objectStore.put(decode(record.v))
                    }
                }
            }
            await transactionDone(tx)
        }
        db.close()
    }
}

async function exportCaches(skipped) {
    if (!globalThis.caches) {
        return []
    }
    const result = []
    for (const name of await caches.keys()) {
        const cache = await caches.open(name)
        const entries = []
        for (const request of await cache.keys()) {
            const response = await cache.match(request)
            if (!response || response.type === 'opaque' || response.type === 'opaqueredirect') {
                skipped.push(`Cache ${name}: ${request.url} is opaque and cannot be read`)
                continue
            }
            entries.push({
                url: request.url,
                requestHeaders: [...request.headers],
                status: response.status,
                statusText: response.statusText,
                headers: [...response.headers],
                body: bytesToBase64(new Uint8Array(await response.arrayBuffer()))
            })
        }
        result.push({ name, entries })
    }
    return result
}

async function importCaches(list) {
    for (const { name, entries } of list) {
        const cache = await caches.open(name)
        for (const entry of entries) {
            const body = NULL_BODY_STATUS.has(entry.status) ? null : base64ToBytes(entry.body)
            await cache.put(
                new Request(entry.url, { headers: entry.requestHeaders }),
                new Response(body, {
                    status: entry.status,
                    statusText: entry.statusText,
                    headers: entry.headers
                })
            )
        }
    }
}

export async function collectSnapshot() {
    const skipped = []
    const snapshot = {
        local: Object.entries(localStorage),
        session: Object.entries(sessionStorage),
        indexedDb: await exportIndexedDb(skipped),
        caches: await exportCaches(skipped)
    }
    return { snapshot, skipped }
}

export async function applySnapshot(snapshot) {
    for (const [key, value] of snapshot.local) {
        localStorage.setItem(key, value)
    }
    for (const [key, value] of snapshot.session) {
        sessionStorage.setItem(key, value)
    }
    await importIndexedDb(snapshot.indexedDb)
    if (snapshot.caches.length && !globalThis.caches) {
        // Without a secure context the browser has no Cache Storage. That part is skipped,
        // everything else still restores.
        const message =
            'Cache Storage needs HTTPS or localhost, so cached responses were not restored'
        console.warn(message)
        return [message]
    }
    await importCaches(snapshot.caches)
    return []
}

export async function clearBrowserStorage() {
    localStorage.clear()
    sessionStorage.clear()
    for (const info of await listDatabases()) {
        await deleteDatabase(info.name)
    }
    if (globalThis.caches) {
        for (const name of await caches.keys()) {
            await caches.delete(name)
        }
    }
    if (navigator.serviceWorker) {
        for (const registration of await navigator.serviceWorker.getRegistrations()) {
            await registration.unregister()
        }
    }
}

export async function gzip(text) {
    const stream = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'))
    return new Response(stream).blob()
}

export async function gunzip(blob) {
    const stream = blob.stream().pipeThrough(new DecompressionStream('gzip'))
    return new Response(stream).text()
}
