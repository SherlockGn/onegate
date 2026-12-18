export function formatSize(bytes) {
    if (bytes < 1024) {
        return `${bytes} B`
    }
    if (bytes < 1024 * 1024) {
        return `${(bytes / 1024).toFixed(1)} KB`
    }
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

export function formatAgo(time) {
    const minutes = Math.round((Date.now() - time) / 60000)
    if (minutes < 1) {
        return 'just now'
    }
    if (minutes < 60) {
        return `${minutes} min ago`
    }
    const hours = Math.round(minutes / 60)
    if (hours < 24) {
        return `${hours} h ago`
    }
    return new Date(time).toLocaleString()
}

export function describeDevice(userAgent) {
    if (!userAgent) {
        return 'Unknown device'
    }
    if (/Shannon agent/i.test(userAgent)) {
        return 'Shannon agent (exe)'
    }
    const browsers = [
        [/Edg\//, 'Edge'],
        [/OPR\//, 'Opera'],
        [/Firefox\//, 'Firefox'],
        [/Chrome\//, 'Chrome'],
        [/Safari\//, 'Safari']
    ]
    const systems = [
        [/iPhone/, 'iPhone'],
        [/iPad/, 'iPad'],
        [/Android/, 'Android'],
        [/Windows/, 'Windows'],
        [/Mac OS X/, 'Mac'],
        [/Linux/, 'Linux']
    ]
    const browser = browsers.find(([pattern]) => pattern.test(userAgent))?.[1] ?? 'Browser'
    const system = systems.find(([pattern]) => pattern.test(userAgent))?.[1] ?? 'unknown system'
    return `${browser} on ${system}`
}
