import http from 'node:http'
import https from 'node:https'
import { isIP } from 'node:net'

export function clientFor(url) {
    return url.protocol === 'https:' ? https : http
}

// Upstream certificates are never verified. The TLS server name comes from the target, not the
// browser's Host header, which Node would use otherwise; '' sends none, as TLS forbids IP names.
export function tlsOptions(url) {
    if (url.protocol !== 'https:') {
        return {}
    }
    return {
        rejectUnauthorized: false,
        servername: isIP(url.hostname) ? '' : url.hostname
    }
}
