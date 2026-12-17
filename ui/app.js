import { api } from './api.js'
import { formatAgo, formatSize } from './format.js'
import {
    applySnapshot,
    clearBrowserStorage,
    collectSnapshot,
    gunzip,
    gzip
} from './storage.js'

const $ = id => document.getElementById(id)

const SAVE_STEPS = ['Back up browser data', 'Clear the browser']
const SKIPPED_KEY = 'onegate.skipped'
const WARNING_KEY = 'onegate.warning'

let backupFailed = false

async function loadState() {
    const res = await api('GET', '/session')
    return res.json()
}

function show(panel) {
    for (const id of ['progress', 'apps', 'error']) {
        $(id).hidden = id !== panel
    }
    $('network').hidden = true
    document.body.classList.toggle('busy', panel === 'progress')
}

function progress(title, steps, active) {
    $('progress-title').textContent = title
    $('progress-steps').replaceChildren(
        ...steps.map((label, i) => {
            const li = document.createElement('li')
            li.textContent = label
            li.className = i < active ? 'done' : i === active ? 'active' : ''
            return li
        })
    )
    show('progress')
}

const STATE_TEXT = { checking: 'Checking…', online: 'Online', offline: 'Unreachable', unknown: 'Status unknown' }

const appStates = new Map()

function setAppState(id, state) {
    const element = appStates.get(id)
    element.dataset.state = state
    element.textContent = STATE_TEXT[state]
}

function appRow(app) {
    const row = document.createElement('div')
    row.className = 'app-row'
    const button = document.createElement('button')
    button.className = 'app'
    const name = document.createElement('span')
    name.className = 'name'
    name.textContent = app.name
    const line = document.createElement('span')
    line.className = 'line'
    const state = document.createElement('span')
    state.className = 'state'
    appStates.set(app.id, state)
    setAppState(app.id, 'checking')
    const meta = document.createElement('span')
    meta.className = 'meta'
    meta.textContent = app.lastUsed
        ? `${formatAgo(app.lastUsed)} · ${formatSize(app.snapshotSize)}`
        : 'Not used yet'
    line.append(state, meta)
    button.append(name, line)
    button.addEventListener('click', () => openApp(app))
    row.append(button)
    if (app.lastUsed) {
        const actions = document.createElement('div')
        actions.className = 'app-actions'
        const view = document.createElement('a')
        view.className = 'link view'
        view.href = `/__gw/data?app=${app.id}`
        view.textContent = 'View data'
        const reset = document.createElement('button')
        reset.className = 'link reset'
        reset.textContent = 'Start fresh'
        reset.addEventListener('click', () => resetApp(app))
        actions.append(view, reset)
        row.append(actions)
    }
    return row
}

async function loadAppStates() {
    try {
        const res = await api('GET', '/apps/status')
        for (const { id, online } of await res.json()) {
            if (appStates.has(id)) {
                setAppState(id, online ? 'online' : 'offline')
            }
        }
    } catch {
        // The status is informational, so a failed check only marks the cards instead of stopping the picker.
        for (const id of appStates.keys()) {
            setAppState(id, 'unknown')
        }
    }
}

async function resetApp(app) {
    if (!confirm(`Start ${app.name} fresh? Your saved data and cookies for it are deleted.`)) {
        return
    }
    await api('DELETE', `/snapshots/${app.id}`)
    showApps(await loadState())
}

function greeting(user) {
    const hour = new Date().getHours()
    const part = hour < 12 ? 'morning' : hour < 18 ? 'afternoon' : 'evening'
    return `Good ${part}, ${user}`
}

function showUser(user) {
    $('user').querySelector('.who-name').textContent = user
    $('user').dataset.initial = user.slice(0, 1).toUpperCase()
}

function showApps(state) {
    showUser(state.user)
    $('greeting').textContent = greeting(state.user)
    appStates.clear()
    $('app-list').replaceChildren(...state.apps.map(appRow))
    if (state.apps.length === 0) {
        const empty = document.createElement('p')
        empty.className = 'empty'
        empty.textContent = 'No apps yet. Add one under Manage.'
        $('app-list').append(empty)
    }
    show('apps')
    loadAppStates()
    loadNetwork()
}

function netLink(url) {
    const row = document.createElement('div')
    row.className = 'net-link'
    const link = document.createElement('a')
    link.href = url
    link.textContent = url
    const copy = document.createElement('button')
    copy.className = 'link copy'
    copy.textContent = 'Copy'
    copy.addEventListener('click', async () => {
        try {
            await navigator.clipboard.writeText(url)
            copy.textContent = 'Copied'
        } catch {
            copy.textContent = 'Failed'
        }
        setTimeout(() => {
            copy.textContent = 'Copy'
        }, 1500)
    })
    row.append(link, copy)
    return row
}

function netGroup(label, urls) {
    const group = document.createElement('div')
    group.className = 'net-group'
    const title = document.createElement('span')
    title.className = 'net-label'
    title.textContent = label
    group.append(title, ...urls.map(netLink))
    return group
}

function netCertificate(certificate) {
    const list = document.createElement('ul')
    list.className = 'net-cert'
    const rows = [
        ['Common name', certificate.cn],
        ['Issuer', certificate.issuer],
        [
            'Valid until',
            new Date(certificate.validTo).toLocaleString(undefined, {
                dateStyle: 'medium',
                timeStyle: 'short'
            })
        ],
        ['Days left', String(certificate.daysLeft)]
    ]
    for (const [label, value] of rows) {
        const li = document.createElement('li')
        const name = document.createElement('span')
        name.className = 'net-label'
        name.textContent = label
        const text = document.createElement('span')
        text.textContent = value ?? 'Unknown'
        li.append(name, text)
        list.append(li)
    }
    return list
}

// The browser itself knows whether the page is a secure context, so ask it
// instead of guessing from the address.
function secureBadge() {
    const secure = window.isSecureContext
    const badge = document.createElement('span')
    badge.className = 'net-secure'
    badge.dataset.state = secure ? 'yes' : 'no'
    badge.textContent = secure ? 'Secure context' : 'Not a secure context'
    return badge
}

async function loadNetwork() {
    const section = $('network')
    let info
    try {
        const res = await api('GET', '/network')
        info = await res.json()
    } catch {
        return
    }
    $('net-current').replaceChildren(
        document.createTextNode(location.href),
        secureBadge()
    )
    const groups = []
    if (info.http) {
        groups.push(netGroup('HTTP', [info.http, info.httpHost].filter(Boolean)))
    }
    if (info.https) {
        groups.push(netGroup('HTTPS', [info.https, info.httpsHost].filter(Boolean)))
    }
    $('net-links').replaceChildren(...groups)
    const certificate = $('net-cert')
    if (info.certificate) {
        certificate.replaceChildren(netCertificate(info.certificate))
    } else {
        const note = document.createElement('p')
        note.className = 'empty'
        note.textContent = 'No HTTPS instance is running.'
        certificate.replaceChildren(note)
    }
    if (!$('apps').hidden) {
        section.hidden = false
    }
}

function showSkipped(skipped) {
    $('skipped').hidden = skipped.length === 0
    $('skipped-list').replaceChildren(
        ...skipped.map(text => {
            const li = document.createElement('li')
            li.textContent = text
            return li
        })
    )
}

async function backupCurrent(state) {
    const app = state.apps.find(a => a.id === state.appId)
    progress(`Saving ${app.name}`, SAVE_STEPS, 0)
    backupFailed = true
    const { snapshot, skipped } = await collectSnapshot()
    await api('PUT', `/snapshots/${app.id}`, await gzip(JSON.stringify(snapshot)))
    backupFailed = false
    progress(`Saving ${app.name}`, SAVE_STEPS, 1)
    return skipped
}

function readSkipped() {
    const raw = sessionStorage.getItem(SKIPPED_KEY)
    if (!raw) {
        return []
    }
    sessionStorage.removeItem(SKIPPED_KEY)
    try {
        return JSON.parse(raw)
    } catch {
        return []
    }
}

async function clearAll() {
    // Server first: once the session has no app, an interrupted clear is never backed up as app state.
    const res = await api('DELETE', '/session/app')
    const { resumeToken } = await res.json()
    await api('POST', '/session/resume', { resumeToken })
    await clearBrowserStorage()
}

async function openApp(app) {
    const steps = ['Restore saved data', 'Open the app']
    progress(`Opening ${app.name}`, steps, 0)
    // The browser holds one app's state at a time, so start from a clean slate before restoring.
    await clearBrowserStorage()
    const res = await api('GET', `/snapshots/${app.id}`)
    let warnings = []
    if (res.status === 200) {
        warnings = await applySnapshot(JSON.parse(await gunzip(await res.blob())))
    }
    if (warnings.length) {
        sessionStorage.setItem(WARNING_KEY, warnings.join(' '))
    }
    progress(`Opening ${app.name}`, steps, 1)
    await api('PUT', '/session/app', { appId: app.id })
    location.replace(app.startPath)
}

async function discard() {
    backupFailed = false
    progress('Discarding unsaved state', ['Clear the browser'], 0)
    await clearAll()
    location.replace('/')
}

async function logout() {
    await api('DELETE', '/session')
    location.replace('/__gw/login')
}

async function refresh() {
    const button = $('refresh')
    button.disabled = true
    try {
        showApps(await loadState())
    } finally {
        button.disabled = false
    }
}

async function start() {
    const state = await loadState()
    showUser(state.user)
    if (location.pathname.startsWith('/__gw/')) {
        // The in-app switch button lands here: leave the open app first, then continue on the root page.
        let skipped = []
        if (state.appId) {
            skipped = await backupCurrent(state)
            await clearAll()
        }
        if (skipped.length) {
            sessionStorage.setItem(SKIPPED_KEY, JSON.stringify(skipped))
        }
        location.replace('/')
        return
    }
    showApps(state)
    showSkipped(readSkipped())
}

window.addEventListener('unhandledrejection', event => {
    $('error-message').textContent = event.reason?.message ?? String(event.reason)
    $('discard').hidden = !backupFailed
    show('error')
})

$('retry').addEventListener('click', () => location.reload())
$('refresh').addEventListener('click', refresh)
$('discard').addEventListener('click', () => discard())
$('logout').addEventListener('click', () => logout())
$('skipped-close').addEventListener('click', () => {
    $('skipped').hidden = true
})

start()
