import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { parseJson5 } from './json5.js'

export const rootDir = path.resolve(import.meta.dirname, '..')
export const dataDir = path.join(rootDir, 'data')
export const BUILTIN_TEST_APP = 'builtin:testapp'

// config.json5 holds the defaults and is tracked in git; config.local.json5
// holds the machine's own settings and is not. Both are JSON5 and are merged
// key by key, so the local file only has to name the keys it changes.
export const CONFIG_FILES = ['config.json5', 'config.local.json5']

const DEFAULTS = {
    host: '0.0.0.0',
    http: { enabled: true, port: 47823 },
    https: { enabled: false, port: 47824, key: null, cert: null, localIpSh: false },
    maxSnapshotMB: 200
}

function isPlainObject(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function clone(value) {
    if (isPlainObject(value)) {
        const out = {}
        for (const [key, item] of Object.entries(value)) {
            out[key] = clone(item)
        }
        return out
    }
    return value
}

// The finest merge there is: two objects are merged key by key, anything else
// is replaced by the later value.
export function mergeConfig(base, override) {
    const out = clone(base)
    for (const [key, value] of Object.entries(override)) {
        if (isPlainObject(value) && isPlainObject(out[key])) {
            out[key] = mergeConfig(out[key], value)
        } else {
            out[key] = clone(value)
        }
    }
    return out
}

async function readConfigFile(name) {
    const file = path.join(rootDir, name)
    let text
    try {
        text = await readFile(file, 'utf8')
    } catch (err) {
        if (err.code === 'ENOENT') {
            return null
        }
        throw err
    }
    const parsed = parseJson5(text, name)
    if (!isPlainObject(parsed)) {
        throw new Error(`${name}: the configuration must be an object`)
    }
    return parsed
}

function checkPort(value, name, errors) {
    if (!Number.isInteger(value) || value < 1 || value > 65535) {
        errors.push(`${name} must be an integer between 1 and 65535`)
    }
}

function validate(config) {
    const errors = []

    if (typeof config.host !== 'string' || !config.host.trim()) {
        errors.push('host must be a non-empty string')
    }
    for (const name of ['http', 'https']) {
        const block = config[name]
        if (!isPlainObject(block)) {
            errors.push(`${name} must be an object`)
            continue
        }
        if (typeof block.enabled !== 'boolean') {
            errors.push(`${name}.enabled must be true or false`)
        }
        checkPort(block.port, `${name}.port`, errors)
    }
    if (isPlainObject(config.https)) {
        if (typeof config.https.localIpSh !== 'boolean') {
            errors.push('https.localIpSh must be true or false')
        }
        for (const name of ['key', 'cert']) {
            const value = config.https[name]
            if (value !== null && value !== undefined && typeof value !== 'string') {
                errors.push(`https.${name} must be a file path`)
            }
        }
    }
    if (typeof config.maxSnapshotMB !== 'number' || !(config.maxSnapshotMB > 0)) {
        errors.push('maxSnapshotMB must be a positive number')
    }
    if (!config.http?.enabled && !config.https?.enabled) {
        errors.push('at least one of http.enabled and https.enabled must be true')
    }
    if (
        config.https?.enabled &&
        !config.https.localIpSh &&
        !(config.https.key && config.https.cert)
    ) {
        errors.push(
            'https is enabled but no certificate is configured: set https.key and https.cert, or set https.localIpSh to true'
        )
    }
    if (
        config.https?.localIpSh &&
        config.https.key &&
        config.https.cert &&
        errors.length === 0
    ) {
        console.log(
            'https.key and https.cert are set, so the local-ip.sh certificate is not used'
        )
    }

    if (errors.length) {
        throw new Error(`Invalid configuration:\n  - ${errors.join('\n  - ')}`)
    }
    return config
}

export async function loadConfig() {
    let config = clone(DEFAULTS)
    for (const name of CONFIG_FILES) {
        const parsed = await readConfigFile(name)
        if (parsed) {
            config = mergeConfig(config, parsed)
        }
    }
    config = validate(config)
    config.maxSnapshotBytes = Math.round(config.maxSnapshotMB * 1024 * 1024)
    // Certificate paths are relative to the data folder, like the database.
    config.https.keyFile = config.https.key
        ? path.resolve(dataDir, config.https.key)
        : null
    config.https.certFile = config.https.cert
        ? path.resolve(dataDir, config.https.cert)
        : null
    return config
}
