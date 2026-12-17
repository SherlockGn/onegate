// Certificate handling for the HTTPS instance.
//
// Two modes:
//   - manual:  https.key and https.cert point at PEM files that onegate only reads.
//              A changed file (a renewed certificate, for example) is picked up
//              and applied without a restart.
//   - local-ip.sh: the wildcard certificate for *.local-ip.sh is downloaded,
//              cached on disk and renewed when it is close to expiry.
//
// Switching to a new certificate never restarts the server: the running HTTPS
// server gets a new secure context, so only new connections use the new
// certificate and open ones finish as usual.

import { X509Certificate } from 'node:crypto'
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { dataDir } from './config.js'

const CERT_URL = 'https://local-ip.sh/server.pem'
const KEY_URL = 'https://local-ip.sh/server.key'
const RENEW_WITHIN_MS = 24 * 60 * 60 * 1000
// The download check runs twice a day; the renewal threshold is a day, so a
// certificate is always renewed before it expires.
const CHECK_INTERVAL_MS = 12 * 60 * 60 * 1000
// Watching two files for changes is cheap, so it happens every minute.
const FILE_CHECK_INTERVAL_MS = 60 * 1000
const DOWNLOAD_TIMEOUT_MS = 30 * 1000
const DEFAULT_CACHE_DIR = path.join(dataDir, 'certs')

function certificateInfo(pem) {
    const x509 = new X509Certificate(pem)
    const subject = x509.subject.split('\n').map(line => line.trim())
    const commonName =
        subject.find(line => line.startsWith('CN='))?.slice(3).trim() ?? null
    const issuer = x509.issuer
        .split('\n')
        .map(line => line.trim())
        .filter(Boolean)
        .join(', ')
    const validTo = new Date(x509.validTo)
    return {
        cn: commonName,
        issuer,
        subject: subject.join(', '),
        validFrom: new Date(x509.validFrom).toISOString(),
        validTo: validTo.toISOString(),
        daysLeft: Math.floor((validTo.getTime() - Date.now()) / (24 * 60 * 60 * 1000))
    }
}

async function fileModified(file) {
    try {
        return (await stat(file)).mtime
    } catch (err) {
        if (err.code === 'ENOENT') {
            return null
        }
        throw err
    }
}

async function writeAtomic(file, data) {
    await mkdir(path.dirname(file), { recursive: true })
    const temporary = `${file}.new`
    await writeFile(temporary, data)
    await rename(temporary, file)
}

async function fetchWithTimeout(url, headers = {}) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS)
    try {
        return await fetch(url, { headers, signal: controller.signal })
    } finally {
        clearTimeout(timer)
    }
}

export function createCertificateManager({ config, onChange }) {
    const options = config.https
    // The key and cert paths say where the certificate lives. With localIpSh
    // onegate downloads the wildcard certificate there and renews it; without
    // it those are the user's own PEM files, which are only read.
    const manual = !options.localIpSh && Boolean(options.keyFile && options.certFile)
    const keyFile = options.keyFile ?? path.join(DEFAULT_CACHE_DIR, 'server.key')
    const certFile = options.certFile ?? path.join(DEFAULT_CACHE_DIR, 'server.pem')

    let current = null
    let timer = null

    function info() {
        return current?.info ?? null
    }

    function isExpiringSoon() {
        if (!current) {
            return true
        }
        const validTo = new Date(current.info.validTo).getTime()
        return validTo - Date.now() < RENEW_WITHIN_MS
    }

    async function readMaterial() {
        const [key, cert] = await Promise.all([
            readFile(keyFile),
            readFile(certFile)
        ])
        return { key, cert, info: certificateInfo(cert) }
    }

    async function apply(material) {
        current = material
        if (onChange) {
            await onChange(material)
        }
    }

    // The manual mode: watch the files and reload when they change.
    async function reloadIfChanged() {
        const modified = await fileModified(certFile)
        const keyModified = await fileModified(keyFile)
        if (!modified || !keyModified) {
            return false
        }
        if (
            current &&
            modified.getTime() === current.certModified &&
            keyModified.getTime() === current.keyModified
        ) {
            return false
        }
        const material = await readMaterial()
        material.certModified = modified.getTime()
        material.keyModified = keyModified.getTime()
        await apply(material)
        console.log(`Certificate reloaded from ${certFile}`)
        return true
    }

    // The local-ip.sh mode: ask for the certificate and keep it when it changed.
    async function download({ force = false } = {}) {
        const modified = force ? null : await fileModified(certFile)
        const headers = {}
        if (modified) {
            headers['if-modified-since'] = modified.toUTCString()
        }
        const response = await fetchWithTimeout(CERT_URL, headers)
        if (response.status === 304) {
            return false
        }
        if (!response.ok) {
            throw new Error(`${CERT_URL} answered ${response.status}`)
        }
        const cert = Buffer.from(await response.arrayBuffer())
        const keyResponse = await fetchWithTimeout(KEY_URL)
        if (!keyResponse.ok) {
            throw new Error(`${KEY_URL} answered ${keyResponse.status}`)
        }
        const key = Buffer.from(await keyResponse.arrayBuffer())
        await writeAtomic(certFile, cert)
        await writeAtomic(keyFile, key)
        const material = {
            key,
            cert,
            info: certificateInfo(cert),
            certModified: (await fileModified(certFile))?.getTime() ?? null,
            keyModified: (await fileModified(keyFile))?.getTime() ?? null
        }
        await apply(material)
        console.log(
            `Certificate downloaded from local-ip.sh (CN ${material.info.cn}, valid until ${material.info.validTo.slice(0, 10)})`
        )
        return true
    }

    async function check() {
        if (manual) {
            await reloadIfChanged()
            return
        }
        if (!isExpiringSoon()) {
            return
        }
        try {
            const changed = await download()
            if (!changed) {
                console.log(
                    'The local-ip.sh certificate has not changed yet, keeping the cached one'
                )
            }
        } catch (err) {
            console.warn(`Could not renew the certificate: ${err.message}`)
            if (current) {
                console.warn('Keeping the certificate already in use')
            }
        }
    }

    async function start() {
        if (manual) {
            let material
            try {
                material = await readMaterial()
            } catch (err) {
                if (err.code === 'ENOENT') {
                    throw new Error(
                        `The certificate file ${err.path} does not exist. Set https.localIpSh to true to use the local-ip.sh certificate, or point https.key and https.cert at your own PEM files.`
                    )
                }
                throw err
            }
            material.certModified = (await fileModified(certFile))?.getTime() ?? null
            material.keyModified = (await fileModified(keyFile))?.getTime() ?? null
            current = material
            return material
        }
        // A cached certificate is better than no HTTPS at all.
        try {
            const material = await readMaterial()
            material.certModified = (await fileModified(certFile))?.getTime() ?? null
            material.keyModified = (await fileModified(keyFile))?.getTime() ?? null
            current = material
            console.log(
                `Using the cached local-ip.sh certificate (CN ${material.info.cn})`
            )
        } catch (err) {
            if (err.code !== 'ENOENT') {
                console.warn(`Could not read the cached certificate: ${err.message}`)
            }
        }
        if (isExpiringSoon()) {
            try {
                await download({ force: !current })
                return current
            } catch (err) {
                if (!current) {
                    throw err
                }
                console.warn(`Could not renew the certificate: ${err.message}`)
            }
        }
        return current
    }

    function schedule() {
        const interval = manual ? FILE_CHECK_INTERVAL_MS : CHECK_INTERVAL_MS
        timer = setInterval(() => {
            check().catch(err => console.warn(err.message))
        }, interval)
        timer.unref?.()
    }

    return {
        start,
        check,
        info,
        manual,
        keyFile,
        certFile,
        schedule,
        stop() {            if (timer) {
                clearInterval(timer)
            }
        }
    }
}
