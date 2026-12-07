import { api } from './api.js'
import { describeDevice, formatAgo } from './format.js'

const $ = id => document.getElementById(id)

function el(tag, props = {}, ...children) {
    const node = Object.assign(document.createElement(tag), props)
    node.append(...children)
    return node
}

function button(text, className, onClick) {
    const node = el('button', { type: 'button', className, textContent: text })
    node.addEventListener('click', () => {
        $('error').hidden = true
        onClick()
    })
    return node
}

function row(title, sub, actions) {
    return el(
        'div',
        { className: 'row' },
        el('div', { className: 'row-main' }, el('strong', { textContent: title }), el('span', { className: 'row-sub', textContent: sub })),
        el('div', { className: 'row-actions' }, ...actions)
    )
}

function editForm(fields, onSave, onCancel) {
    const form = el('form', { className: 'form row-edit' }, ...fields)
    form.append(el('div', { className: 'row-actions' }, el('button', { type: 'submit', className: 'primary', textContent: 'Save' }), button('Cancel', 'ghost', onCancel)))
    form.addEventListener('submit', event => {
        event.preventDefault()
        $('error').hidden = true
        onSave(form)
    })
    return form
}

async function loadApps() {
    const res = await api('GET', '/apps')
    const list = await res.json()
    $('app-list').replaceChildren(...list.map(appRow))
    if (list.length === 0) {
        $('app-list').append(el('p', { className: 'empty', textContent: 'No apps yet' }))
    }
}

function appRow(app) {
    const view = row(app.name, app.target, [
        button('Edit', 'ghost', () => view.replaceWith(appEdit(app, view))),
        button('Delete', 'danger', () => deleteApp(app))
    ])
    return view
}

function appEdit(app, view) {
    const form = editForm(
        [
            el('input', { name: 'name', value: app.name, required: true, placeholder: 'Name' }),
            el('input', { name: 'target', value: app.target, required: true, placeholder: 'Target' })
        ],
        form => updateApp(app.id, form),
        () => form.replaceWith(view)
    )
    form.elements.target.setAttribute('list', 'targets')
    return form
}

async function updateApp(id, form) {
    await api('PUT', `/apps/${id}`, { name: form.elements.name.value, target: form.elements.target.value })
    await loadApps()
    await loadActivity()
}

async function deleteApp(app) {
    if (!confirm(`Delete ${app.name}? Saved data of all users for this app is deleted too.`)) {
        return
    }
    await api('DELETE', `/apps/${app.id}`)
    await loadApps()
    await loadActivity()
}

async function addApp(form) {
    const { name, target } = form.elements
    await api('POST', '/apps', { name: name.value, target: target.value })
    form.reset()
    await loadApps()
    await loadActivity()
}

async function loadUsers() {
    const res = await api('GET', '/users')
    $('user-list').replaceChildren(...(await res.json()).map(userRow))
}

function userRow(user) {
    const actions = [button('Set password', 'ghost', () => view.replaceWith(passwordEdit(user, view)))]
    if (!user.self) {
        actions.push(button('Delete', 'danger', () => deleteUser(user)))
    }
    const view = row(user.self ? `${user.name} (you)` : user.name, `Added ${new Date(user.createdAt).toLocaleDateString()}`, actions)
    return view
}

function passwordEdit(user, view) {
    const form = editForm(
        [el('input', { name: 'password', type: 'password', required: true, autocomplete: 'new-password', placeholder: `New password for ${user.name}` })],
        form => setPassword(user, form),
        () => form.replaceWith(view)
    )
    return form
}

async function setPassword(user, form) {
    await api('PUT', `/users/${user.id}`, { password: form.elements.password.value })
    await loadUsers()
    await loadSessions()
    await loadActivity()
}

async function deleteUser(user) {
    if (!confirm(`Delete ${user.name}? Their saved data of all apps is deleted too.`)) {
        return
    }
    await api('DELETE', `/users/${user.id}`)
    await loadUsers()
    await loadSessions()
    await loadActivity()
}

async function addUser(form) {
    const { name, password } = form.elements
    await api('POST', '/users', { name: name.value, password: password.value })
    form.reset()
    await loadUsers()
    await loadSessions()
    await loadActivity()
}

async function loadSessions() {
    const res = await api('GET', '/sessions')
    $('session-list').replaceChildren(...(await res.json()).map(sessionRow))
}

function sessionRow(session) {
    const where = session.app ? ` · in ${session.app}` : ''
    const title = `${session.user} · ${describeDevice(session.userAgent)}${session.current ? ' (this device)' : ''}`
    const sub = `Last seen ${formatAgo(session.lastSeen ?? session.createdAt)} · signed in ${new Date(session.createdAt).toLocaleDateString()}${where}`
    const actions = session.current ? [] : [button('Sign out', 'danger', () => signOut(session))]
    return row(title, sub, actions)
}

async function signOut(session) {
    if (!confirm(`Sign out ${session.user} on ${describeDevice(session.userAgent)}? Changes made there since its last app switch are not saved.`)) {
        return
    }
    await api('DELETE', `/sessions/${session.handle}`)
    await loadSessions()
    await loadActivity()
}

async function loadActivity() {
    const res = await api('GET', '/activity')
    const list = await res.json()
    $('activity-list').replaceChildren(
        ...list.map(entry =>
            row(
                entry.detail ? `${entry.action}: ${entry.detail}` : entry.action,
                `${entry.user ?? 'unknown'} · ${formatAgo(entry.at)} · ${entry.ip ?? ''}`,
                []
            )
        )
    )
    if (list.length === 0) {
        $('activity-list').append(el('p', { className: 'empty', textContent: 'No activity yet' }))
    }
}

window.addEventListener('unhandledrejection', event => {
    $('error').textContent = event.reason?.message ?? String(event.reason)
    $('error').hidden = false
})

for (const [id, handler] of [
    ['app-add', addApp],
    ['user-add', addUser]
]) {
    $(id).addEventListener('submit', event => {
        event.preventDefault()
        $('error').hidden = true
        handler(event.target)
    })
}

loadApps()
loadUsers()
loadSessions()
loadActivity()
