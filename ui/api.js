export async function api(method, path, body) {
    const init = { method, headers: {} }
    if (body instanceof Blob) {
        init.body = body
        init.headers['content-type'] = 'application/octet-stream'
    } else if (body !== undefined) {
        init.body = JSON.stringify(body)
        init.headers['content-type'] = 'application/json'
    }
    const res = await fetch(`/__gw/api${path}`, init)
    if (res.status === 401) {
        location.replace('/__gw/login')
    }
    if (!res.ok) {
        const data = await res.json()
        throw new Error(data.error)
    }
    return res
}
