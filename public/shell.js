// Shared layout of the operator pages: session, sidebar, connection badge and the small
// rendering helpers every page uses. No framework, no inline scripts (strict CSP). Every
// value coming from the API is rendered with textContent, never as markup.

import { LANGUAGES, language, locale, setLanguage, t, translatePage, translateText } from './i18n.js'

const TOKEN_KEY = 'isbe-evidence-operator-token'
const SVG_NS = 'http://www.w3.org/2000/svg'

// ---------- session and API ----------

export class UnauthorizedError extends Error {}

function readToken() {
    try {
        return sessionStorage.getItem(TOKEN_KEY)
    } catch {
        return null
    }
}

function storeToken(value) {
    try {
        if (value === null) sessionStorage.removeItem(TOKEN_KEY)
        else sessionStorage.setItem(TOKEN_KEY, value)
    } catch {
        // Storage unavailable (private mode): the session lasts until reload.
    }
}

let token = readToken()

/** Raw request with the operator token; 401 always ends the session. */
export async function request(method, path, { json, body, type } = {}) {
    const headers = { authorization: `Bearer ${token}` }
    if (json !== undefined) headers['content-type'] = 'application/json'
    if (type !== undefined) headers['content-type'] = type
    const response = await fetch(path, { method, headers, ...(json !== undefined ? { body: JSON.stringify(json) } : body !== undefined ? { body } : {}) })
    if (response.status === 401) throw new UnauthorizedError()
    return response
}

const ERROR_TEXT = {
    'not-a-pdf': t('El archivo no es un PDF.'),
    'invalid-file-name': t('El nombre del archivo no es válido.'),
    FST_ERR_CTP_BODY_TOO_LARGE: t('El archivo supera el tamaño máximo permitido.'),
    'unsupported-document': t('El PDF no se puede procesar.'),
    'not-failed': t('Ese registro no está fallido.'),
    'stamped-not-registered': t('El PDF sellado todavía no tiene su registro confirmado.'),
    'setup-incomplete': t('El servicio todavía no puede registrar: completa la configuración.'),
    'not-registered': t('Solo se puede publicar un archivo cuyo registro está confirmado en la red.'),
    'document-missing': t('El archivo ya no está en este servicio.'),
    'not-found': t('No se encontró.'),
    'invalid-hash': t('La huella no es un SHA-256 válido (0x seguido de 64 caracteres hexadecimales).'),
    'internal-error': t('Error interno del servicio. Revisa los logs.'),
}

const UNSUPPORTED_REASON = {
    encrypted: t('El PDF está cifrado con contraseña: no se puede procesar.'),
    unreadable: t('El archivo está dañado o no es un PDF válido.'),
    'no-pages': t('El PDF no tiene páginas.'),
}

export class ApiError extends Error {
    constructor(message, code, payload) {
        super(message)
        this.code = code
        this.payload = payload
    }
}

/** JSON request; a non-2xx answer becomes an ApiError with a message for people. */
export async function call(method, path, options) {
    const response = await request(method, path, options)
    let payload = null
    try {
        payload = await response.json()
    } catch {
        payload = null
    }
    if (!response.ok) {
        const message =
            payload?.error === 'unsupported-document'
                ? UNSUPPORTED_REASON[payload.reason] ?? ERROR_TEXT['unsupported-document']
                : translateText(payload?.message) ?? ERROR_TEXT[payload?.error] ?? `Error ${response.status}`
        throw new ApiError(message, payload?.error ?? null, payload)
    }
    return payload
}

export async function download(path, fileName) {
    const response = await request('GET', path)
    if (!response.ok) {
        let code = null
        try {
            code = (await response.json()).error
        } catch {
            code = null
        }
        throw new Error(ERROR_TEXT[code] ?? `Error ${response.status}`)
    }
    saveBlob(await response.blob(), fileName)
}

export function saveBlob(blob, fileName) {
    const url = URL.createObjectURL(blob)
    const link = element('a', { attributes: { href: url, download: fileName } })
    document.body.append(link)
    link.click()
    link.remove()
    setTimeout(() => URL.revokeObjectURL(url), 10_000)
}

export function downloadJson(fileName, value) {
    saveBlob(new Blob([`${JSON.stringify(value, null, 2)}\n`], { type: 'application/json' }), fileName)
}

// ---------- rendering helpers ----------

export const $ = (id) => document.getElementById(id)

export function element(tag, options = {}, children = []) {
    const node = document.createElement(tag)
    if (options.className) node.className = options.className
    if (options.text !== undefined) node.textContent = options.text
    for (const [name, value] of Object.entries(options.attributes ?? {})) node.setAttribute(name, value)
    for (const child of children) if (child) node.append(child)
    return node
}

const ICON_PATHS = {
    // Standard copy icon: two overlapping squares.
    copy: ['M9 9h10v10H9z', 'M5 15V5h10'],
    check: ['M5 12.5l4.5 4.5L19 7.5'],
    edit: ['M4 20h4L18.5 9.5l-4-4L4 16v4z', 'M13.5 6.5l4 4'],
    upload: ['M12 16V4', 'M7 9l5-5 5 5', 'M4 16v4h16v-4'],
    download: ['M12 4v12', 'M7 11l5 5 5-5', 'M4 20h16'],
    file: ['M6 3h8l4 4v14H6z', 'M14 3v4h4'],
    list: ['M8 6h12', 'M8 12h12', 'M8 18h12', 'M4 6h.01', 'M4 12h.01', 'M4 18h.01'],
    settings: ['M4 7h10', 'M18 7h2', 'M4 17h4', 'M12 17h8', 'M14 5v4', 'M8 15v4'],
    more: ['M5 12h.01', 'M12 12h.01', 'M19 12h.01'],
    external: ['M14 4h6v6', 'M20 4l-9 9', 'M18 14v6H4V6h6'],
    refresh: ['M20 11a8 8 0 1 0-2.3 5.7', 'M20 4v7h-7'],
    alert: ['M12 4l9 16H3z', 'M12 10v4', 'M12 17h.01'],
    info: ['M12 3a9 9 0 1 1 0 18 9 9 0 0 1 0-18z', 'M12 11v6', 'M12 7.5h.01'],
    close: ['M6 6l12 12', 'M18 6L6 18'],
    menu: ['M4 7h16', 'M4 12h16', 'M4 17h16'],
    logout: ['M15 4h4v16h-4', 'M10 8l-4 4 4 4', 'M6 12h10'],
    plug: ['M9 3v5', 'M15 3v5', 'M6 8h12v3a6 6 0 0 1-12 0z', 'M12 17v4'],
    rocket: ['M12 15l-3-3c1-4 4-8 10-9-1 6-5 9-9 10z', 'M9 12l-4 1-1 4 4-1', 'M12 15l-1 4 4-1 1-4'],
    wallet: ['M4 7h14a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4z', 'M4 7V6a2 2 0 0 1 2-2h10', 'M16 13.5h.01'],
    key: ['M8 14a4 4 0 1 1 0-8 4 4 0 0 1 0 8z', 'M11 11l9 9', 'M16 16l2-2', 'M18.5 18.5l2-2'],
    stamp: ['M9 4h6l-1 7h-4z', 'M5 14h14v3H5z', 'M7 20h10'],
    sliders: ['M4 6h16', 'M4 12h16', 'M4 18h16', 'M9 4v4', 'M15 10v4', 'M7 16v4'],
    search: ['M11 4a7 7 0 1 1 0 14 7 7 0 0 1 0-14z', 'M20 20l-4-4'],
    globe: ['M12 3a9 9 0 1 1 0 18 9 9 0 0 1 0-18z', 'M3 12h18', 'M12 3c2.5 2.5 3.5 5.5 3.5 9s-1 6.5-3.5 9c-2.5-2.5-3.5-5.5-3.5-9s1-6.5 3.5-9z'],
}

/** Line icon (ISBE: line, no fill, 24 px by default), decorative unless a label is given. */
export function icon(name, { size = 24, label = null } = {}) {
    const svg = document.createElementNS(SVG_NS, 'svg')
    svg.setAttribute('viewBox', '0 0 24 24')
    svg.setAttribute('width', String(size))
    svg.setAttribute('height', String(size))
    svg.setAttribute('class', 'icon')
    svg.setAttribute('fill', 'none')
    svg.setAttribute('stroke', 'currentColor')
    svg.setAttribute('stroke-width', '1.5')
    svg.setAttribute('stroke-linecap', 'round')
    svg.setAttribute('stroke-linejoin', 'round')
    if (label === null) svg.setAttribute('aria-hidden', 'true')
    else {
        svg.setAttribute('role', 'img')
        svg.setAttribute('aria-label', label)
    }
    for (const d of ICON_PATHS[name] ?? []) {
        const path = document.createElementNS(SVG_NS, 'path')
        path.setAttribute('d', d)
        svg.append(path)
    }
    return svg
}

export function badge([label, tone]) {
    return element('span', { className: `badge badge-${tone}`, text: label })
}

export function showMessage(target, text) {
    if (!target) return
    target.textContent = text ?? ''
    target.hidden = !text
}

/** Notice with an icon: tone is info, success, warning or danger. */
export function callout(tone, text, children = []) {
    const glyph = { success: 'check', warning: 'alert', danger: 'alert', info: 'info' }[tone] ?? 'info'
    return element('div', { className: `callout callout-${tone}`, attributes: { role: tone === 'danger' ? 'alert' : 'status' } }, [
        icon(glyph),
        element('div', { className: 'callout-body' }, [text && element('p', { text }), ...children]),
    ])
}

/**
 * Pill button. `accent` is the highlighted action of a screen (purple, one per screen);
 * `arrow` adds the official ISBE arrow, only for the action that moves a flow forward.
 */
export function button(label, handler, { primary = true, small = false, glyph = null, danger = false, accent = false, arrow = false } = {}) {
    const node = element('button', {
        className: ['button', primary ? '' : 'button-ghost', accent ? 'button-accent' : '', small ? 'button-small' : '', danger ? 'button-danger' : '', arrow ? 'button-arrow' : ''].filter(Boolean).join(' '),
        attributes: { type: 'button' },
    })
    if (glyph) node.append(icon(glyph, { size: 16 }))
    node.append(document.createTextNode(label))
    node.addEventListener('click', () => handler(node))
    return node
}

export async function copyText(text) {
    // The Clipboard API only exists in secure contexts (https or localhost).
    if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text)
        return true
    }
    // Plain http: the old way still works from a user gesture.
    const area = element('textarea', { attributes: { readonly: '', 'aria-hidden': 'true' } })
    area.value = text
    area.className = 'sr-only'
    document.body.append(area)
    area.select()
    let copied = false
    try {
        copied = document.execCommand('copy')
    } catch {
        copied = false
    }
    area.remove()
    return copied
}

/** Icon button that copies `value` whole and confirms it with a check mark. */
export function copyButton(value, label) {
    const node = element('button', { className: 'icon-button copy-button', attributes: { type: 'button', 'aria-label': t('Copiar {label}', { label }), title: t('Copiar {label}', { label }) } }, [icon('copy', { size: 16 })])
    const status = element('span', { className: 'sr-only', attributes: { role: 'status' } })
    node.addEventListener('click', async () => {
        let copied = false
        try {
            copied = await copyText(value)
        } catch {
            copied = false
        }
        node.replaceChildren(icon(copied ? 'check' : 'alert', { size: 16 }))
        node.classList.toggle('is-copied', copied)
        node.title = copied ? t('Copiado') : t('No se pudo copiar: selecciónalo a mano')
        status.textContent = copied ? t('{label} copiado', { label }) : t('No se pudo copiar')
        setTimeout(() => {
            node.replaceChildren(icon('copy', { size: 16 }))
            node.classList.remove('is-copied')
            node.title = t('Copiar {label}', { label })
            status.textContent = ''
        }, 1800)
    })
    return element('span', { className: 'copy-wrap' }, [node, status])
}

/** Value (maybe shortened for display) with its copy button, which always copies it whole. */
export function copyable(value, label, display = value) {
    return element('span', { className: 'copyable' }, [element('code', { className: 'copy-value', text: display, attributes: { title: value } }), copyButton(value, label)])
}

export function details(rows) {
    return element(
        'dl',
        { className: 'details' },
        rows.filter(Boolean).flatMap(([term, value]) => [element('dt', { text: term }), element('dd', {}, [typeof value === 'string' ? document.createTextNode(value) : value])])
    )
}

/**
 * Settings rows: label (and an optional hint) on the left, value or control on the right,
 * separated by hairlines. Each row is [label, value] or [label, value, hint].
 */
export function settingRows(rows) {
    return element(
        'div',
        { className: 'setting-rows' },
        rows.filter(Boolean).map(([label, value, hint]) =>
            element('div', { className: 'setting-row' }, [
                element('div', { className: 'setting-label' }, [element('span', { text: label }), hint && element('span', { className: 'hint', text: hint })]),
                element('div', { className: 'setting-value' }, [typeof value === 'string' ? document.createTextNode(value) : value]),
            ])
        )
    )
}

// ---------- floating menu ----------

const MENU_GAP = 4
const VIEWPORT_MARGIN = 8
let openMenuState = null

function closeMenu({ restoreFocus = true } = {}) {
    if (openMenuState === null) return
    const { panel, trigger, cleanup } = openMenuState
    openMenuState = null
    cleanup()
    panel.remove()
    trigger.setAttribute('aria-expanded', 'false')
    if (restoreFocus) trigger.focus()
}

/**
 * Places the panel against its trigger: below and right-aligned when it fits, above when it
 * does not, always inside the viewport. Fixed positioning, so no scrolling container clips it.
 */
function placeMenu(panel, trigger) {
    const anchor = trigger.getBoundingClientRect()
    const { width, height } = panel.getBoundingClientRect()
    const below = window.innerHeight - anchor.bottom - MENU_GAP - VIEWPORT_MARGIN
    const above = anchor.top - MENU_GAP - VIEWPORT_MARGIN
    const upward = height > below && above > below
    const top = upward ? anchor.top - MENU_GAP - height : anchor.bottom + MENU_GAP
    const left = Math.min(Math.max(anchor.right - width, VIEWPORT_MARGIN), window.innerWidth - width - VIEWPORT_MARGIN)
    panel.style.top = `${Math.max(top, VIEWPORT_MARGIN)}px`
    panel.style.left = `${left}px`
    panel.style.maxHeight = `${Math.max(upward ? above : below, 160)}px`
    panel.dataset.placement = upward ? 'top' : 'bottom'
}

/**
 * Button that opens a menu of actions. `items` is a list of { label, run, tone? } or null for
 * a separator. `onError` receives the error an action throws.
 */
export function menuButton(items, label, onError) {
    const trigger = element('button', { className: 'icon-button', attributes: { type: 'button', 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'aria-label': label, title: t('Más acciones') } }, [icon('more')])
    trigger.addEventListener('click', (event) => {
        event.stopPropagation()
        const wasOpen = openMenuState?.trigger === trigger
        closeMenu({ restoreFocus: false })
        if (!wasOpen) openMenu(trigger, items, label, onError)
    })
    trigger.addEventListener('keydown', (event) => {
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
        event.preventDefault()
        closeMenu({ restoreFocus: false })
        openMenu(trigger, items, label, onError, event.key === 'ArrowUp' ? 'last' : 'first')
    })
    return trigger
}

function openMenu(trigger, items, label, onError, focus = 'first') {
    const panel = element('div', { className: 'menu', attributes: { role: 'menu', 'aria-label': label } })
    for (const item of items) {
        if (item === null) {
            if (panel.lastElementChild && !panel.lastElementChild.classList.contains('menu-separator')) panel.append(element('div', { className: 'menu-separator', attributes: { role: 'separator' } }))
            continue
        }
        const entry = element('button', { className: `menu-item${item.tone === 'danger' ? ' menu-item-danger' : ''}`, attributes: { type: 'button', role: 'menuitem', tabindex: '-1' } }, [item.glyph ? icon(item.glyph, { size: 16 }) : null, element('span', { text: item.label })])
        entry.addEventListener('click', async () => {
            closeMenu()
            try {
                await item.run()
            } catch (error) {
                onError?.(error)
            }
        })
        panel.append(entry)
    }
    if (panel.lastElementChild?.classList.contains('menu-separator')) panel.lastElementChild.remove()
    document.body.append(panel)
    placeMenu(panel, trigger)
    trigger.setAttribute('aria-expanded', 'true')

    const entries = [...panel.querySelectorAll('.menu-item')]
    const move = (to) => entries[(to + entries.length) % entries.length]?.focus()
    panel.addEventListener('keydown', (event) => {
        const index = entries.indexOf(document.activeElement)
        if (event.key === 'ArrowDown') move(index + 1)
        else if (event.key === 'ArrowUp') move(index - 1)
        else if (event.key === 'Home') move(0)
        else if (event.key === 'End') move(entries.length - 1)
        else if (event.key === 'Escape') closeMenu()
        else if (event.key === 'Tab') closeMenu({ restoreFocus: false })
        else return
        if (event.key !== 'Tab') event.preventDefault()
    })
    // Anything that moves the trigger closes the menu rather than leaving it floating apart.
    // Scroll events may target the window or the document, which are not inside anything.
    const inside = (target, node) => target instanceof Node && node.contains(target)
    const onPointer = (event) => {
        if (!inside(event.target, panel) && !inside(event.target, trigger)) closeMenu({ restoreFocus: false })
    }
    const onMove = (event) => {
        if (!inside(event.target, panel)) closeMenu({ restoreFocus: false })
    }
    const onResize = () => closeMenu({ restoreFocus: false })
    document.addEventListener('pointerdown', onPointer, true)
    window.addEventListener('scroll', onMove, true)
    window.addEventListener('resize', onResize)
    openMenuState = {
        panel,
        trigger,
        cleanup: () => {
            document.removeEventListener('pointerdown', onPointer, true)
            window.removeEventListener('scroll', onMove, true)
            window.removeEventListener('resize', onResize)
        },
    }
    move(focus === 'last' ? entries.length - 1 : 0)
}

/** Small status line: a coloured dot and a short text. */
export function statusLine(tone, text) {
    return element('span', { className: 'status-line' }, [element('span', { className: `status-dot status-${tone}`, attributes: { 'aria-hidden': 'true' } }), element('span', { text })])
}

export function shortHash(hash, head = 10, tail = 6) {
    return hash ? (hash.length > head + tail + 1 ? `${hash.slice(0, head)}…${hash.slice(-tail)}` : hash) : ''
}

export function shortDid(did) {
    if (!did) return ''
    const match = /^(did:isbe:(?:svc:)?[a-z-]+:)(z\w+)(.*)$/.exec(did)
    return match ? `${match[1]}${match[2].slice(0, 6)}…${match[2].slice(-4)}${match[3]}` : shortHash(did)
}

export function formatUtc(iso) {
    return iso ? `${iso.slice(0, 19).replace('T', ' ')} UTC` : '—'
}

/** Local date for lists; the full UTC time stays in the title. */
export function formatDate(iso) {
    if (!iso) return '—'
    try {
        return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(iso))
    } catch {
        return formatUtc(iso)
    }
}

export function formatBytes(bytes) {
    if (bytes < 1024) return `${bytes} B`
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

// ---------- signing outside Stamp (ISBE DID Generator) ----------

/**
 * Link that opens the transaction in ISBE DID Generator (desktop app) for review. The app
 * shows what it signs and never sends it; the signed transaction comes back by paste.
 */
export function signLink(transaction) {
    const bytes = new TextEncoder().encode(JSON.stringify(transaction))
    const base64url = btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
    return `isbe-didgen://sign?tx=${base64url}`
}

/** The ways to get a transaction signed: the desktop app first, did-gen on the command line otherwise. */
export function signingOptions(transaction, fileName, commands) {
    const link = signLink(transaction)
    return [
        element('div', { className: 'actions' }, [
            element('a', { className: 'button', text: t('Abrir en ISBE DID Generator'), attributes: { href: link } }),
            element('span', { className: 'muted small' }, [document.createTextNode(`${t('Enlace de firma')} `), copyButton(link, t('enlace de firma'))]),
        ]),
        element('p', {
            className: 'muted small',
            text: t('La aplicación muestra la operación para que la revises antes de firmar; firmar no la envía. Copia la firma que te devuelve y pégala abajo. Si firma otra persona, en su equipo, envíale el enlace.'),
        }),
        element('details', { className: 'disclosure' }, [
            element('summary', { text: t('Sin la aplicación: con el archivo y did-gen en la línea de comandos') }),
            element('div', { className: 'actions' }, [
                button(t('Descargar {fileName}', { fileName }), () => downloadJson(fileName, transaction), { small: true, primary: false, glyph: 'download' }),
                element('span', { className: 'muted small' }, [document.createTextNode(`${t('Transacción sin firmar (JSON)')} `), copyButton(JSON.stringify(transaction), t('transacción sin firmar'))]),
            ]),
            ...commands,
        ]),
    ]
}

// ---------- connection state (connector) ----------

export const CONNECTION = {
    PENDING: { key: 'pending', label: t('Pendiente de configurar'), tone: 'neutral' },
    INCOMPLETE: { key: 'incomplete', label: t('Configuración incompleta'), tone: 'warning' },
    CHECKING: { key: 'checking', label: t('Comprobando conexión'), tone: 'neutral' },
    CONNECTED: { key: 'connected', label: t('Conectado'), tone: 'success' },
    NO_PERMISSION: { key: 'no-permission', label: t('Conectado sin permisos'), tone: 'warning' },
    ERROR: { key: 'error', label: t('Error de conexión'), tone: 'danger' },
}

const NETWORK_CHECKS = ['access', 'network', 'contract']

/** The independent checks of the connection, as the setup assistant evaluates them. */
export const CHECK_TITLE = {
    access: t('Conectividad RPC'),
    network: t('Red y chain id'),
    contract: t('Registro de evidencias (contrato y ABI)'),
    key: t('Clave firmante del servicio'),
    'service-did': t('Service DID activo'),
    'key-binding': t('La clave firmante es la del Service DID'),
    entity: t('DID de la entidad'),
    role: t('Permiso de registro (HASH_TIMESTAMP_ROLE)'),
    balance: t('Saldo para las comisiones'),
    registry: t('Simulación de registro'),
}

/** One state out of the independent checks: an answering RPC is not a configured service. */
export function connectionState(connection, ready) {
    if (!connection) return CONNECTION.CHECKING
    const check = (id) => connection.checks.find((item) => item.id === id)
    if (check('access')?.state === 'missing' && !connection.completedAt) return CONNECTION.PENDING
    if (NETWORK_CHECKS.some((id) => check(id)?.state === 'error')) return CONNECTION.ERROR
    if (ready) return CONNECTION.CONNECTED
    if (connection.checks.some((item) => item.state === 'error')) return CONNECTION.ERROR
    if (check('role')?.state === 'missing') return CONNECTION.NO_PERMISSION
    return CONNECTION.INCOMPLETE
}

// ---------- brand ----------

const BRAND = '/ui/brand'

function image(src, alt, className) {
    return element('img', { className, attributes: { src: `${BRAND}/${src}`, alt, decoding: 'async' } })
}

/** ISBE logo: the negative version on black, the positive one on light backgrounds. */
function logo(variant, className) {
    return image(variant === 'negative' ? 'isbe-rgb-neg.svg' : 'isbe-rgb-pos.svg', 'ISBE', className)
}

/** Institutional strip at the foot of every screen: Alastria. */
function institutionalFooter() {
    return element('footer', { className: 'site-footer' }, [
        image('alastria-color.svg', 'Alastria', 'logo-alastria'),
    ])
}

// ---------- the shell ----------

const NAV = [
    { id: 'register', href: '/', label: t('Registrar documento'), glyph: 'upload' },
    { id: 'documents', href: '/#/documentos', label: t('Documentos registrados'), glyph: 'list' },
    { id: 'verify', href: '/#/verificar', label: t('Verificar evidencia'), glyph: 'search' },
    { id: 'settings', href: '/settings', label: t('Configuración'), glyph: 'settings' },
]

const listeners = new Set()
let connectionInfo = { ready: false, connection: null }

/** Called with { ready, connection, state } every time the connection is refreshed. */
export function onConnection(listener) {
    listeners.add(listener)
    listener({ ...connectionInfo, state: connectionState(connectionInfo.connection, connectionInfo.ready) })
}

export function currentConnection() {
    return { ...connectionInfo, state: connectionState(connectionInfo.connection, connectionInfo.ready) }
}

/** Reads the last connection status; `recheck` asks the chain again (slower). */
export async function refreshConnection({ recheck = false } = {}) {
    if (recheck || connectionInfo.connection === null) {
        renderConnection(CONNECTION.CHECKING)
        try {
            await call('GET', '/setup/api/status')
        } catch (error) {
            if (error instanceof UnauthorizedError) throw error
            // The badge shows whatever the checks stored, including their errors.
        }
    }
    connectionInfo = await call('GET', '/operator/connection')
    const state = connectionState(connectionInfo.connection, connectionInfo.ready)
    renderConnection(state)
    for (const listener of listeners) listener({ ...connectionInfo, state })
    return { ...connectionInfo, state }
}

function renderConnection(state) {
    const target = $('shell-connection')
    if (!target) return
    const entity = connectionInfo.connection?.entityDid
    const account = connectionInfo.connection?.account
    const chain = connectionInfo.connection?.chainId
    target.replaceChildren(
        element('a', { className: 'connection-card', attributes: { href: '/settings#conexion' } }, [
            element('span', { className: `status-dot status-${state.tone}${state.key === 'checking' ? ' is-pulsing' : ''}`, attributes: { 'aria-hidden': 'true' } }),
            element('span', { className: 'connection-text' }, [
                element('span', { className: 'connection-label', text: state.label }),
                element('span', { className: 'connection-meta', text: entity ? shortDid(entity) : account ? shortHash(account, 8, 6) : chain ? t('Red {chain}', { chain }) : t('Red ISBE') }),
            ]),
        ])
    )
}

function renderSidebar(active, page) {
    const sidebar = $('sidebar')
    const nav = element(
        'nav',
        { className: 'nav', attributes: { 'aria-label': t('Secciones') } },
        NAV.map((item) =>
            element('a', { className: `nav-item${item.id === active ? ' is-active' : ''}`, attributes: { href: item.href, ...(item.id === active ? { 'aria-current': 'page' } : {}), 'data-nav': item.id } }, [
                icon(item.glyph),
                element('span', { text: item.label }),
            ])
        )
    )
    const setupLink = element('a', { className: `nav-item nav-setup${active === 'setup' ? ' is-active' : ''}`, attributes: { href: '/setup', id: 'shell-setup-link', hidden: '', ...(active === 'setup' ? { 'aria-current': 'page' } : {}) } }, [
        icon('rocket'),
        element('span', { text: t('Puesta en marcha') }),
    ])
    sidebar.replaceChildren(
        element('div', { className: 'brand' }, [
            element('a', { className: 'brand-home', attributes: { href: '/', title: t('Registrar documento') } }, [logo('negative', 'brand-logo')]),
            element('div', { className: 'brand-product' }, [element('strong', { text: 'ISBE Stamp' }), element('span', { text: t('Registro de evidencias') })]),
            element('button', { className: 'icon-button sidebar-close', attributes: { type: 'button', 'aria-label': t('Cerrar menú'), id: 'shell-close' } }, [icon('close')]),
        ]),
        nav,
        setupLink,
        element('div', { className: 'sidebar-footer' }, [
            element('div', { attributes: { id: 'shell-connection' } }),
            element('button', { className: 'nav-item nav-logout', attributes: { type: 'button', id: 'shell-logout' } }, [icon('logout'), element('span', { text: t('Cerrar sesión') })]),
            languageSwitch(),
        ]),
    )
    // Small screens: logo top left, the menu on the right.
    const topbar = $('topbar')
    if (topbar) {
        topbar.replaceChildren(
            element('a', { attributes: { href: '/', title: page } }, [logo('positive', 'topbar-logo')]),
            element('button', { className: 'icon-button', attributes: { type: 'button', 'aria-label': t('Abrir menú'), 'aria-controls': 'sidebar', 'aria-expanded': 'false', id: 'shell-open' } }, [icon('menu')]),
        )
    }
    document.querySelector('.main')?.append(institutionalFooter())
    const close = () => {
        document.body.classList.remove('sidebar-open')
        $('shell-open')?.setAttribute('aria-expanded', 'false')
    }
    $('shell-open')?.addEventListener('click', () => {
        document.body.classList.add('sidebar-open')
        $('shell-open')?.setAttribute('aria-expanded', 'true')
        sidebar.querySelector('a')?.focus()
    })
    $('shell-close').addEventListener('click', close)
    document.querySelector('.sidebar-backdrop')?.addEventListener('click', close)
    sidebar.addEventListener('click', (event) => {
        if (event.target.closest('a')) close()
    })
    document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') close()
    })
    $('shell-logout').addEventListener('click', () => logout())
    // The assistant stays one click away until the setup has been completed once. Until the
    // status arrives the last known answer is used, so moving between pages never flickers.
    setupLink.hidden = active !== 'setup' && rememberedSetupDone()
    onConnection(({ connection, ready }) => {
        if (connection === null) return
        const done = Boolean(connection.completedAt) && ready
        rememberSetupDone(done)
        setupLink.hidden = done && active !== 'setup'
    })
}

const SETUP_DONE_KEY = 'isbe-evidence-setup-done'

function rememberedSetupDone() {
    try {
        return sessionStorage.getItem(SETUP_DONE_KEY) === '1'
    } catch {
        return false
    }
}

function rememberSetupDone(done) {
    try {
        sessionStorage.setItem(SETUP_DONE_KEY, done ? '1' : '0')
    } catch {
        // Storage unavailable: the link is decided once the status arrives.
    }
}

/** Marks the active section when a page switches views without reloading. */
export function setActiveNav(id) {
    for (const link of document.querySelectorAll('[data-nav]')) {
        const isActive = link.dataset.nav === id
        link.classList.toggle('is-active', isActive)
        if (isActive) link.setAttribute('aria-current', 'page')
        else link.removeAttribute('aria-current')
    }
}

/** Interface language selector; changing it reloads the page in the new language. */
function languageSwitch() {
    const select = element(
        'select',
        { className: 'language-select', attributes: { 'aria-label': t('Idioma') } },
        Object.entries(LANGUAGES).map(([value, name]) => element('option', { text: name, attributes: { value, ...(value === language ? { selected: '' } : {}) } }))
    )
    select.addEventListener('change', () => setLanguage(select.value))
    return element('label', { className: 'language-switch' }, [icon('globe', { size: 16 }), select])
}

function renderLogin(onSubmit) {
    const screen = $('login-screen')
    const input = element('input', { attributes: { id: 'token', name: 'token', type: 'password', autocomplete: 'off', required: '', minlength: '32', spellcheck: 'false' } })
    const error = element('p', { className: 'form-error', attributes: { id: 'login-error', role: 'alert', hidden: '' } })
    const form = element('form', { className: 'login-card' }, [
        element('h1', { text: 'ISBE Stamp' }),
        element('p', { className: 'muted', text: t('Registro de evidencias de documentos en la red ISBE. Accede con el token de operador de este servicio.') }),
        element('label', { text: t('Token de operador'), attributes: { for: 'token' } }),
        input,
        element('p', { className: 'muted small' }, [
            document.createTextNode(`${t('Se creó al arrancar el servicio por primera vez, en')} `),
            element('code', { text: 'local-secrets/operator.token' }),
            document.createTextNode(`. ${t('Ábrelo con un editor de texto y copia su contenido.')}`),
        ]),
        element('button', { className: 'button button-accent button-block button-arrow', text: t('Entrar'), attributes: { type: 'submit' } }),
        error,
        languageSwitch(),
    ])
    form.addEventListener('submit', async (event) => {
        event.preventDefault()
        showMessage(error, '')
        const submit = form.querySelector('button')
        submit.disabled = true
        try {
            await onSubmit(input.value.trim())
        } catch (failure) {
            showMessage(error, failure instanceof UnauthorizedError ? t('Token incorrecto.') : failure.message)
        } finally {
            submit.disabled = false
        }
    })
    screen.replaceChildren(
        element('header', { className: 'login-header' }, [logo('positive')]),
        element('main', { className: 'login-main' }, [form]),
        institutionalFooter(),
    )
}

let onLogout = null

export function logout(message) {
    token = null
    storeToken(null)
    try {
        sessionStorage.removeItem(SETUP_DONE_KEY)
    } catch {
        // Storage unavailable: nothing was remembered.
    }
    connectionInfo = { ready: false, connection: null }
    onLogout?.()
    $('app').hidden = true
    $('login-screen').hidden = false
    const input = $('token')
    if (input) input.value = ''
    showMessage($('login-error'), message)
    input?.focus()
}

/** Turns an error into a message in `target`, or ends the session on 401. */
export function handleError(error, target) {
    if (error instanceof UnauthorizedError) {
        logout(t('El token no es válido o la sesión expiró.'))
        return
    }
    showMessage(target, error.message || t('No se pudo contactar con el servicio.'))
}

/** Runs an operation from a button, showing its error in `target`; true when it worked. */
export async function act(node, target, operation) {
    if (node) node.disabled = true
    showMessage(target, '')
    try {
        await operation()
        return true
    } catch (error) {
        handleError(error, target)
        return false
    } finally {
        if (node) node.disabled = false
    }
}

/**
 * Mounts the layout and the login gate. `enter` runs once the token is accepted; it receives
 * the operator config. The page stays hidden until then.
 */
export function startShell({ active, page, enter, leave }) {
    onLogout = leave ?? null
    translatePage()
    renderSidebar(active, page)
    const begin = async (candidate) => {
        token = candidate
        const config = await call('GET', '/operator/config')
        storeToken(token)
        $('login-screen').hidden = true
        $('app').hidden = false
        await enter(config)
        refreshConnection().catch((error) => {
            if (error instanceof UnauthorizedError) logout(t('El token no es válido o la sesión expiró.'))
        })
    }
    renderLogin(begin)
    if (token) {
        begin(token).catch(() => logout())
    } else {
        $('login-screen').hidden = false
        $('token')?.focus()
    }
}
