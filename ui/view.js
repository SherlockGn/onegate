const MAX_DEPTH = 3
const MAX_TEXT = 200

export function truncate(text) {
    return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}…` : text
}

export function preview(value, depth = 0) {
    if (value === null || value === undefined || typeof value === 'boolean' || typeof value === 'number') {
        return String(value)
    }
    if (typeof value === 'bigint') {
        return `${value}n`
    }
    if (typeof value === 'string') {
        return JSON.stringify(truncate(value))
    }
    if (value instanceof Date) {
        return `Date(${Number.isNaN(value.getTime()) ? 'Invalid' : value.toISOString()})`
    }
    if (value instanceof File) {
        return `File(${value.name}, ${value.type || '?'}, ${value.size} B)`
    }
    if (value instanceof Blob) {
        return `Blob(${value.type || '?'}, ${value.size} B)`
    }
    if (value instanceof ArrayBuffer) {
        return `ArrayBuffer(${value.byteLength} B)`
    }
    if (ArrayBuffer.isView(value)) {
        const items = value instanceof DataView ? [] : Array.from(value.slice(0, 8))
        return `${value.constructor.name}(${value.byteLength} B)[${items.join(', ')}${value.length > 8 ? ', …' : ''}]`
    }
    if (depth >= MAX_DEPTH) {
        return '…'
    }
    if (Array.isArray(value)) {
        return `[${value.map(v => preview(v, depth + 1)).join(', ')}]`
    }
    if (value instanceof Map) {
        const entries = [...value].map(([k, v]) => `${preview(k, depth + 1)} => ${preview(v, depth + 1)}`)
        return `Map{${entries.join(', ')}}`
    }
    if (value instanceof Set) {
        return `Set{${[...value].map(v => preview(v, depth + 1)).join(', ')}}`
    }
    if (typeof value === 'object') {
        const fields = Object.entries(value).map(([k, v]) => `${k}: ${preview(v, depth + 1)}`)
        return `{${fields.join(', ')}}`
    }
    return String(value)
}

export function table(headers, rows) {
    if (rows.length === 0) {
        const p = document.createElement('p')
        p.className = 'empty'
        p.textContent = 'Empty'
        return p
    }
    const wrap = document.createElement('div')
    wrap.className = 'table-wrap'
    const element = document.createElement('table')
    const head = element.createTHead().insertRow()
    for (const header of headers) {
        const th = document.createElement('th')
        th.textContent = header
        head.append(th)
    }
    const body = element.createTBody()
    for (const row of rows) {
        const tr = body.insertRow()
        for (const cell of row) {
            tr.insertCell().textContent = cell
        }
    }
    wrap.append(element)
    return wrap
}

export function setSection(id, count, ...content) {
    document.getElementById(`${id}-count`).textContent = `(${count})`
    document.getElementById(id).replaceChildren(...content)
}

export function schemaText(store) {
    const indexes = store.indexes.map(
        index =>
            `${index.name}(${JSON.stringify(index.keyPath)}${index.unique ? ', unique' : ''}${index.multiEntry ? ', multiEntry' : ''})`
    )
    return [
        `keyPath: ${JSON.stringify(store.keyPath)}`,
        `autoIncrement: ${store.autoIncrement}`,
        `indexes: ${indexes.join(', ') || 'none'}`
    ].join(' · ')
}

export function storeBlock(title, schema, rows) {
    const block = document.createElement('div')
    block.className = 'db'
    const heading = document.createElement('h3')
    heading.textContent = title
    const description = document.createElement('p')
    description.className = 'schema'
    description.textContent = schema
    block.append(heading, description, table(['Key', 'Value'], rows))
    return block
}
