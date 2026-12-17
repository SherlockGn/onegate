// The addresses onegate is reachable at, for the picker panel and the startup
// log. The magic host name of local-ip.sh (192-168-31-157.local-ip.sh) points
// at the machine's own IP through public DNS, so it also works on a phone.

import os from 'node:os'
import { isSecureRequest } from './http-util.js'

function isPrivate(address) {
    return (
        address.startsWith('10.') ||
        address.startsWith('192.168.') ||
        /^172\.(1[6-9]|2\d|3[01])\./.test(address)
    )
}

export function lanAddresses() {
    const found = []
    for (const list of Object.values(os.networkInterfaces())) {
        for (const entry of list ?? []) {
            if (
                entry.family === 'IPv4' &&
                !entry.internal &&
                isPrivate(entry.address)
            ) {
                found.push(entry.address)
            }
        }
    }
    return found
}

// The address the client actually reached, so the link always works for the
// device that is looking at it.
export function lanAddress(req) {
    const local = req?.socket?.localAddress
    if (local && isPrivate(local)) {
        return local
    }
    return lanAddresses()[0] ?? null
}

export function localIpHost(ip) {
    return ip ? `${ip.replace(/\./g, '-')}.local-ip.sh` : null
}

export function networkInfo(req, runtime) {
    const ip = lanAddress(req)
    const host = localIpHost(ip)
    const target = ip ?? host
    const httpPort = runtime.http?.port ?? null
    const httpsPort = runtime.https?.port ?? null
    return {
        ip,
        host,
        // Whether this request came over TLS. The browser knows the more
        // precise answer (window.isSecureContext), the panel asks it there.
        secure: isSecureRequest(req),
        http: httpPort && target ? `http://${target}:${httpPort}` : null,
        https: httpsPort && target ? `https://${target}:${httpsPort}` : null,
        httpHost:
            httpPort && host ? `http://${host}:${httpPort}` : null,
        httpsHost:
            httpsPort && host ? `https://${host}:${httpsPort}` : null,
        certificate: runtime.certificate ?? null
    }
}
