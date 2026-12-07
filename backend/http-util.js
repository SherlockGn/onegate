export class HttpError extends Error {
    constructor(status, message) {
        super(message)
        this.status = status
    }
}

export async function readBody(req, limit) {
    const chunks = []
    let size = 0
    for await (const chunk of req) {
        size += chunk.length
        if (size > limit) {
            throw new HttpError(413, `Body is larger than ${limit} bytes`)
        }
        chunks.push(chunk)
    }
    return Buffer.concat(chunks)
}

export async function readJson(req) {
    const body = await readBody(req, 64 * 1024)
    try {
        return JSON.parse(body.toString('utf8'))
    } catch {
        throw new HttpError(400, 'Body must be JSON')
    }
}

export function sendJson(res, status, value, headers = {}) {
    const body = Buffer.from(JSON.stringify(value))
    res.writeHead(status, {
        ...headers,
        'content-type': 'application/json; charset=utf-8',
        'content-length': body.length,
        'cache-control': 'no-store'
    })
    res.end(body)
}

export function sendEmpty(res, headers = {}) {
    res.writeHead(204, { ...headers, 'cache-control': 'no-store' })
    res.end()
}

export function redirect(res, location) {
    res.writeHead(302, { location, 'cache-control': 'no-store' })
    res.end()
}

export function wantsHtml(req) {
    return (
        req.method === 'GET' && (req.headers.accept ?? '').includes('text/html')
    )
}
