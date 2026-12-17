// Certificate handling for the HTTPS instance.
//
// Two modes:
//   - manual:  https.key and https.cert point at PEM files that onegate only reads.
//              A changed file (a renewed certificate, for example) is picked up
//              and applied without a restart.
//   - local-ip.sh: the wildcard certificate for *.local-ip.sh is downloaded,
//              cached on disk and renewed an hour before it expires.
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
// The wildcard certificate is renewed an hour before it expires. Asking
// earlier would not help: local-ip.sh publishes a new one when it renews its
// own certificate, and until then the old one is still the current one.
const RENEW_WITHIN_MS = 60 * 60 * 1000
// How long to wait before asking again after a download that brought no new
// certificate. local-ip.sh is a free service, so it is not asked more often.
const RETRY_INTERVAL_MS = 15 * 60 * 1000
// A timer cannot wait longer than this.
const MAX_TIMEOUT_MS = 2 ** 31 - 1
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
    // When the certificate was last asked for, so it is not asked twice in a row.
    let lastAttemptAt = 0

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

    // How long until the renewal is due. Zero when it is due now.
    function renewalDelay() {
        if (!current) {
            return 0
        }
        return new Date(current.info.validTo).getTime() - RENEW_WITHIN_MS - Date.now()
    }

    function setTimer(delay) {
        if (timer) {
            clearTimeout(timer)
            timer = null
        }
        timer = setTimeout(() => {
            timer = null
            onTimer()
        }, delay)
        timer.unref?.()
    }

    function onTimer() {
        const wait = renewalDelay()
        if (wait > 0) {
            // The certificate is not due yet: wait again without asking anyone.
            setTimer(Math.min(wait, MAX_TIMEOUT_MS))
            return
        }
        renew().catch(err => console.warn(err.message))
    }

    async function renew() {
        const since = Date.now() - lastAttemptAt
        if (lastAttemptAt && since < RETRY_INTERVAL_MS) {
            // Asked a moment ago; the next attempt waits.
            setTimer(RETRY_INTERVAL_MS - since)
            return
        }
        lastAttemptAt = Date.now()
        let changed = false
        try {
            changed = await download()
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
        if (changed) {
            const wait = renewalDelay()
            setTimer(wait > 0 ? Math.min(wait, MAX_TIMEOUT_MS) : RETRY_INTERVAL_MS)
        } else {
            setTimer(RETRY_INTERVAL_MS)
        }
    }

    async function check() {
        if (manual) {
            await reloadIfChanged()
            return
        }
        if (!current) {
            // Without a certificate the HTTPS instance cannot start, so one
            // download is worth an attempt.
            await renew()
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
            lastAttemptAt = Date.now()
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
        if (manual) {
            timer = setInterval(() => {
                check().catch(err => console.warn(err.message))
            }, FILE_CHECK_INTERVAL_MS)
            timer.unref?.()
            return
        }
        const wait = renewalDelay()
        if (wait > 0) {
            // The certificate is renewed an hour before it expires.
            setTimer(Math.min(wait, MAX_TIMEOUT_MS))
            return
        }
        if (current) {
            setTimer(0)
            return
        }
        // There is no certificate at all. start() has just tried, so the next
        // attempt waits instead of asking local-ip.sh twice in a row.
        setTimer(RETRY_INTERVAL_MS)
    }

    return {
        start,
        check,
        info,
        manual,
        keyFile,
        certFile,
        schedule,
        stop() {
            if (timer) {
                clearTimeout(timer)
            }
        }
    }
}
