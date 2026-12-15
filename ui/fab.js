;(() => {
    if (window.top !== window || document.getElementById('onegate-fab')) {
        return
    }
    const SIZE = 46
    const MARGIN = 8
    const DRAG_THRESHOLD = 6
    const SNAP = '260ms cubic-bezier(0.2, 0.8, 0.2, 1)'
    const saved = document.currentScript.dataset

    const host = document.createElement('div')
    host.id = 'onegate-fab'
    host.style.cssText = 'position: fixed; z-index: 2147483647; touch-action: none'
    const root = host.attachShadow({ mode: 'closed' })
    root.innerHTML = `
        <style>
            button {
                display: grid;
                place-items: center;
                width: ${SIZE}px;
                height: ${SIZE}px;
                padding: 0;
                border: 0;
                border-radius: 50%;
                background: #d97757;
                color: #faf9f5;
                box-shadow: 0 2px 8px rgb(20 20 19 / 0.25);
                cursor: grab;
                opacity: 0.88;
                -webkit-tap-highlight-color: transparent;
                transition: transform 120ms ease;
            }
            button:hover { opacity: 1; background: #c96442; }
            button:active { transform: scale(0.94); }
            button:focus-visible { outline: 2px solid #c96442; outline-offset: 2px; }
            svg { width: 20px; height: 20px; }
            .safe-area {
                position: fixed;
                visibility: hidden;
                pointer-events: none;
                padding: env(safe-area-inset-top) env(safe-area-inset-right)
                    env(safe-area-inset-bottom) env(safe-area-inset-left);
            }
        </style>
        <div class="safe-area"></div>
        <button type="button" aria-label="Switch app" title="Switch app">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="square">
                <path d="M6 20V11a6 6 0 0 1 12 0v9" />
            </svg>
        </button>`
    const button = root.querySelector('button')
    const safeArea = root.querySelector('.safe-area')

    // A warning left behind by the picker, for example a snapshot part that could not restore.
    const pending = sessionStorage.getItem('onegate.warning')
    if (pending) {
        sessionStorage.removeItem('onegate.warning')
        const toast = document.createElement('div')
        toast.textContent = pending
        toast.style.cssText = [
            'position: fixed',
            'left: 50%',
            'bottom: 20px',
            'transform: translateX(-50%)',
            'max-width: min(80vw, 320px)',
            'padding: 10px 14px',
            'border-radius: 10px',
            'background: #faf9f5',
            'color: #141413',
            'font: 13px/1.45 system-ui, -apple-system, sans-serif',
            'box-shadow: 0 4px 16px rgb(20 20 19 / 0.28)'
        ].join(';')
        root.append(toast)
        setTimeout(() => toast.remove(), 10000)
    }

    let edge = saved.edge ?? 'right'
    let ratio = saved.ratio === undefined ? 1 : Number(saved.ratio)
    let start = null
    let dragging = false
    let draggedSinceDown = false

    function clamp(value, low, high) {
        return Math.min(Math.max(value, low), Math.max(low, high))
    }

    function bounds() {
        const inset = getComputedStyle(safeArea)
        return {
            minX: parseFloat(inset.paddingLeft) + MARGIN,
            maxX: window.innerWidth - parseFloat(inset.paddingRight) - MARGIN - SIZE,
            minY: parseFloat(inset.paddingTop) + MARGIN,
            maxY: window.innerHeight - parseFloat(inset.paddingBottom) - MARGIN - SIZE
        }
    }

    function moveTo(x, y) {
        host.style.left = `${x}px`
        host.style.top = `${y}px`
    }

    function place() {
        const b = bounds()
        const alongX = b.minX + Math.max(0, b.maxX - b.minX) * ratio
        const alongY = b.minY + Math.max(0, b.maxY - b.minY) * ratio
        const positions = {
            left: [b.minX, alongY],
            right: [Math.max(b.minX, b.maxX), alongY],
            top: [alongX, b.minY],
            bottom: [alongX, Math.max(b.minY, b.maxY)]
        }
        moveTo(...positions[edge])
    }

    function snapToNearestEdge() {
        const b = bounds()
        const rect = host.getBoundingClientRect()
        const x = clamp(rect.left, b.minX, b.maxX)
        const y = clamp(rect.top, b.minY, b.maxY)
        const distance = {
            left: rect.left - b.minX,
            right: b.maxX - rect.left,
            top: rect.top - b.minY,
            bottom: b.maxY - rect.top
        }
        edge = Object.keys(distance).reduce((best, side) =>
            distance[side] < distance[best] ? side : best
        )
        ratio =
            edge === 'left' || edge === 'right'
                ? (y - b.minY) / Math.max(1, b.maxY - b.minY)
                : (x - b.minX) / Math.max(1, b.maxX - b.minX)
        host.style.transition = `left ${SNAP}, top ${SNAP}`
        place()
        savePosition()
    }

    async function savePosition() {
        try {
            await fetch('/__gw/api/session/fab', {
                method: 'PUT',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ edge, ratio }),
                keepalive: true
            })
        } catch {
            // Swallowed so a failed save never reaches the host app's unhandledrejection handler.
        }
    }

    button.addEventListener('pointerdown', event => {
        const rect = host.getBoundingClientRect()
        start = { x: event.clientX, y: event.clientY, left: rect.left, top: rect.top }
        dragging = false
        draggedSinceDown = false
        host.style.transition = 'none'
        button.setPointerCapture(event.pointerId)
    })

    button.addEventListener('pointermove', event => {
        if (!start) {
            return
        }
        const dx = event.clientX - start.x
        const dy = event.clientY - start.y
        if (!dragging && Math.hypot(dx, dy) < DRAG_THRESHOLD) {
            return
        }
        dragging = true
        moveTo(
            clamp(start.left + dx, 0, window.innerWidth - SIZE),
            clamp(start.top + dy, 0, window.innerHeight - SIZE)
        )
    })

    function endPointer() {
        if (!start) {
            return
        }
        const wasDragging = dragging
        start = null
        dragging = false
        if (wasDragging) {
            draggedSinceDown = true
            snapToNearestEdge()
        }
    }

    button.addEventListener('pointerup', endPointer)
    button.addEventListener('pointercancel', endPointer)

    button.addEventListener('click', event => {
        // detail is 0 for Enter and Space, which never follow a drag.
        if (event.detail !== 0 && draggedSinceDown) {
            return
        }
        location.href = '/__gw/'
    })

    window.addEventListener('resize', () => {
        host.style.transition = 'none'
        place()
    })

    document.body.append(host)
    place()
})()
