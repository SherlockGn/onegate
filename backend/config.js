import { readFile } from 'node:fs/promises'
import path from 'node:path'

export const rootDir = path.resolve(import.meta.dirname, '..')
export const BUILTIN_TEST_APP = 'builtin:testapp'

async function readRawConfig() {
    const file = path.join(rootDir, 'config.json')
    try {
        return JSON.parse(await readFile(file, 'utf8'))
    } catch (err) {
        if (err.code === 'ENOENT') {
            console.log(`${file} not found, using defaults`)
            return {}
        }
        throw err
    }
}

export async function loadConfig() {
    const raw = await readRawConfig()
    return {
        host: raw.host ?? '0.0.0.0',
        port: raw.port ?? 47823,
        tls: raw.tls
            ? {
                  key: await readFile(path.resolve(rootDir, raw.tls.key)),
                  cert: await readFile(path.resolve(rootDir, raw.tls.cert))
              }
            : null,
        maxSnapshotBytes: (raw.maxSnapshotMB ?? 200) * 1024 * 1024
    }
}
