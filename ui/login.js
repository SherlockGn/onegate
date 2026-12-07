const form = document.getElementById('login')
const error = document.getElementById('error')
const submit = form.querySelector('button')

async function login() {
    const data = Object.fromEntries(new FormData(form))
    const res = await fetch('/__gw/api/session', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(data)
    })
    if (!res.ok) {
        const body = await res.json()
        throw new Error(body.error)
    }
    location.replace('/__gw/')
}

window.addEventListener('unhandledrejection', event => {
    error.textContent = event.reason?.message ?? String(event.reason)
    error.hidden = false
    submit.disabled = false
})

form.addEventListener('submit', event => {
    event.preventDefault()
    error.hidden = true
    submit.disabled = true
    login()
})
