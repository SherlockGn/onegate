export const SESSION_COOKIE = 'onegate_sid'

const TEN_YEARS_SECONDS = 10 * 365 * 24 * 60 * 60

export function parseCookieHeader(header) {
    if (!header) {
        return []
    }
    const list = []
    for (const part of header.split(';')) {
        const eq = part.indexOf('=')
        if (eq < 0) {
            continue
        }
        list.push({
            name: part.slice(0, eq).trim(),
            value: part.slice(eq + 1).trim()
        })
    }
    return list
}

export function stripCookie(header, name) {
    return parseCookieHeader(header)
        .filter(c => c.name !== name)
        .map(c => `${c.name}=${c.value}`)
        .join('; ')
}

export function defaultPath(requestPath) {
    if (!requestPath.startsWith('/')) {
        return '/'
    }
    const slash = requestPath.lastIndexOf('/')
    return slash === 0 ? '/' : requestPath.slice(0, slash)
}

export function parseSetCookie(raw, requestPath, now) {
    const [pair, ...attributes] = raw.split(';')
    const eq = pair.indexOf('=')
    const cookie = {
        name: eq < 0 ? '' : pair.slice(0, eq).trim(),
        value: eq < 0 ? pair.trim() : pair.slice(eq + 1).trim(),
        path: defaultPath(requestPath),
        expires: null,
        httpOnly: false,
        secure: false,
        sameSite: null
    }
    let maxAge = null
    for (const attribute of attributes) {
        const eqAt = attribute.indexOf('=')
        const key = (eqAt < 0 ? attribute : attribute.slice(0, eqAt))
            .trim()
            .toLowerCase()
        const value = eqAt < 0 ? '' : attribute.slice(eqAt + 1).trim()
        if (key === 'path' && value.startsWith('/')) {
            cookie.path = value
        } else if (key === 'expires') {
            const time = Date.parse(value)
            if (!Number.isNaN(time)) {
                cookie.expires = time
            }
        } else if (key === 'max-age' && /^-?\d+$/.test(value)) {
            maxAge = Number(value)
        } else if (key === 'httponly') {
            cookie.httpOnly = true
        } else if (key === 'secure') {
            cookie.secure = true
        } else if (key === 'samesite' && value) {
            cookie.sameSite = value
        }
    }
    if (maxAge !== null) {
        cookie.expires = now + maxAge * 1000
    }
    return cookie
}

export function isExpired(cookie, now) {
    return cookie.expires !== null && cookie.expires <= now
}

export function serializeSetCookie(cookie, secureRequest, now) {
    const parts = [`${cookie.name}=${cookie.value}`, `Path=${cookie.path}`]
    if (isExpired(cookie, now)) {
        parts.push('Max-Age=0')
    } else if (cookie.expires !== null) {
        parts.push(`Expires=${new Date(cookie.expires).toUTCString()}`)
    }
    if (cookie.httpOnly) {
        parts.push('HttpOnly')
    }
    // A cookie the app marked Secure keeps that flag on secure requests only:
    // over plain HTTP the browser would drop it anyway.
    const secure = cookie.secure && secureRequest
    if (secure) {
        parts.push('Secure')
    }
    if (cookie.sameSite && (secure || cookie.sameSite.toLowerCase() !== 'none')) {
        parts.push(`SameSite=${cookie.sameSite}`)
    }
    return parts.join('; ')
}

export function expireCookie(name, cookiePath) {
    return `${name}=; Path=${cookiePath}; Max-Age=0`
}

// The session cookie is only marked Secure when HTTPS is the only instance.
// Cookies do not care about ports, and a Secure cookie is not sent over plain
// HTTP, so marking it would hide the login on the HTTP instance.
export function sessionCookie(id, httpsOnly) {
    const secure = httpsOnly ? '; Secure' : ''
    return `${SESSION_COOKIE}=${id}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${TEN_YEARS_SECONDS}${secure}`
}
