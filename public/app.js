// Operator pages: register a document, the registered documents and verification.
// No framework, no inline scripts (strict CSP). Every value coming from the API is rendered
// with textContent, never innerHTML: file names are chosen by users and must never become markup.

import {
    $,
    act,
    badge,
    button,
    call,
    callout,
    copyable,
    details,
    download,
    element,
    formatBytes,
    formatDate,
    formatUtc,
    handleError,
    icon,
    menuButton,
    onConnection,
    request,
    setActiveNav,
    shortDid,
    shortHash,
    showMessage,
    startShell,
} from './shell.js'
import { locale, t, translateText } from './i18n.js'

const PAGE_SIZE = 20
const REACH_RETRY_MS = 10_000
const AUTO_REFRESH_MS = 10_000
const VERIFY_PAGE = 10

const SIGNATURE_LABEL = {
    unsigned: t('Sin firma electrónica'),
    'signed-without-docmdp': t('Firmado (sin certificación)'),
    'docmdp-1': t('Certificado: no admite cambios (DocMDP 1)'),
    'docmdp-2': t('Certificado: solo formularios y firmas (DocMDP 2)'),
    'docmdp-3': t('Certificado: admite anotaciones (DocMDP 3)'),
    'locked-1': t('Firmado y bloqueado: no admite cambios'),
    'locked-2': t('Firmado y bloqueado: solo formularios y firmas'),
    'locked-3': t('Firmado y bloqueado: admite anotaciones'),
}

const SKIP_REASON = {
    'hash-only-policy': t('La firma del PDF no admite cambios (está certificado o bloqueado): se registró su huella sin añadir el sello, para no invalidarla.'),
    'docmdp-forbids-annotations': t('La firma del PDF solo admite rellenar formularios y firmar: añadir el sello la invalidaría, así que solo se registró su huella.'),
    'no-free-space': t('No había espacio libre y la firma del PDF no admite añadir páginas: solo se registró su huella.'),
    'original-document-missing': t('El PDF original ya no está en este servicio.'),
    'already-stamped-copy': t('Este archivo ya es una copia sellada registrada por tu entidad: no se le añade otro sello.'),
    'prior-stamp-kept': t('El PDF ya llevaba un sello ISBE: se registró tal cual, sin añadir otro.'),
}

const WARNING = {
    'already-processed': t('Este PDF ya estaba registrado en este servicio: se muestra el registro existente y no se envió ninguna transacción.'),
    'docmdp-no-changes': SKIP_REASON['hash-only-policy'],
    'docmdp-forbids-annotations': SKIP_REASON['docmdp-forbids-annotations'],
    'already-stamped-copy': SKIP_REASON['already-stamped-copy'],
    'prior-stamp-kept': SKIP_REASON['prior-stamp-kept'],
    'original-not-registered': t('La transacción todavía no está confirmada. El sello se generará solo en cuanto lo esté; puedes seguir trabajando.'),
    'original-failed': t('El registro en la red falló, así que no se generó el sello. Revisa el motivo y reinténtalo desde Documentos registrados.'),
    'stamp-on-appended-page': t('No había espacio libre en la última página: el sello se añadió en una página final.'),
    'no-free-space-for-stamp': SKIP_REASON['no-free-space'],
    'original-document-missing': SKIP_REASON['original-document-missing'],
    'stamped-not-registered': t('El PDF sellado está generado, pero su registro aún no está confirmado. Podrás descargarlo en cuanto lo esté.'),
    'stamped-failed': t('El registro del PDF sellado falló: el original sigue registrado. Reinténtalo desde Documentos registrados, sin volver a registrar el original.'),
}

const MARKER_BACKING = {
    backed: [t('Respaldado en la red'), 'success', t('La huella que cita el sello está registrada y la transacción que indica es la de ese registro.')],
    'hash-registered': [t('Huella registrada'), 'warning', t('La huella que cita el sello está registrada, pero no por la transacción que indica el sello.')],
    'not-registered': [t('Sin respaldo'), 'danger', t('La huella que cita el sello no está registrada en esta red: puede ser una copia, una falsificación o de otro entorno.')],
    unchecked: [t('Sin comprobar'), 'neutral', t('No se pudo contrastar con la red.')],
}

let config = null
let offset = 0
let refreshTimer = null
let ready = false
let selected = null
/** Whether verifiers can reach the files this instance publishes; null until known. */
let reach = null

// ---------- routing ----------

const VIEWS = { '': 'register', '#/documentos': 'documents', '#/verificar': 'verify' }

function route() {
    const [path, query] = location.hash.split('?')
    const view = VIEWS[path] ?? 'register'
    for (const id of ['register', 'documents', 'verify']) $(`view-${id}`).hidden = id !== view
    setActiveNav(view)
    document.title = `ISBE Stamp · ${{ register: t('Registrar documento'), documents: t('Documentos registrados'), verify: t('Verificar evidencia') }[view]}`
    clearTimeout(refreshTimer)
    if (view === 'register') loadRecent()
    if (view === 'documents') loadDocuments()
    if (view === 'verify') {
        const hash = new URLSearchParams(query ?? '').get('hash')
        if (hash) {
            showVerifyTab('hash')
            $('verify-hash').value = hash
            verifyHash(hash)
        }
    }
}

// ---------- shared rendering ----------

function stateOf(evidence) {
    const { original, stamped } = evidence
    if (original.status === 'failed') return [t('Fallido'), 'danger']
    if (original.status !== 'registered') return [t('Pendiente de confirmación'), 'warning']
    if (evidence.stampStatus === 'skipped') return [t('Registrado'), 'success']
    if (evidence.stampStatus === 'pending') return [t('Sello en preparación'), 'warning']
    if (stamped?.status === 'failed') return [t('Sellado fallido'), 'danger']
    if (stamped?.status !== 'registered') return [t('Sellado pendiente'), 'warning']
    return [t('Registrado y sellado'), 'success']
}

function isUnfinished(evidence) {
    const statuses = [evidence.original.status, evidence.stamped?.status]
    return statuses.includes('draft') || statuses.includes('pending') || (evidence.stampStatus === 'pending' && evidence.original.status === 'registered')
}

function isStampedAvailable(evidence) {
    return evidence.stamped?.status === 'registered'
}

function failedHash(evidence) {
    if (evidence.original.status === 'failed') return evidence.original.hash
    if (evidence.stamped?.status === 'failed') return evidence.stamped.hash
    return null
}

function stampedName(fileName) {
    return fileName.replace(/\.pdf$/i, '') + t('-sellado.pdf')
}

function transactionValue(hash) {
    if (!hash) return element('span', { className: 'muted', text: '—' })
    const parts = [copyable(hash, t('transacción'), shortHash(hash, 12, 8))]
    if (config?.explorerTxUrl) {
        parts.push(
            element('a', { className: 'icon-link', attributes: { href: config.explorerTxUrl.replace('{tx}', hash), target: '_blank', rel: 'noopener noreferrer', title: t('Ver en el explorador') } }, [
                icon('external', { size: 15, label: t('Ver en el explorador') }),
            ])
        )
    }
    return element('span', { className: 'inline-values' }, parts)
}

function verifyLink(hash, label = t('Verificar evidencia')) {
    return element('a', { className: 'button button-ghost', attributes: { href: `#/verificar?hash=${hash}` } }, [icon('search', { size: 16 }), document.createTextNode(label)])
}

// ---------- identity strip (who registers) ----------

/** Who the evidence is attributed to, as recorded: an entity DID or, with ROLE, an account. */
function issuerRow(evidence) {
    if (evidence.issuerDid) return [t('Entidad'), copyable(evidence.issuerDid, t('DID de la entidad'), shortDid(evidence.issuerDid))]
    if (evidence.issuerAccount) return [t('Cuenta autorizada'), copyable(evidence.issuerAccount, t('cuenta firmante'), shortHash(evidence.issuerAccount, 10, 6))]
    return null
}

function renderIdentity({ connection, ready: isReady, state }) {
    ready = isReady
    const strip = $('identity-strip')
    const entity = connection?.entityDid
    // An authorised account (ROLE) registers in its own name: never shown as an entity.
    const account = connection?.mode === 'role' ? connection.account : null
    const identity = account
        ? element('div', { className: 'identity-value' }, [copyable(account, t('cuenta firmante'), shortHash(account, 8, 6))])
        : entity
          ? element('div', { className: 'identity-value' }, [copyable(entity, t('DID de la entidad'), shortDid(entity))])
          : element('div', { className: 'muted small', text: connection?.mode === 'role' ? t('Cuenta sin determinar') : t('Entidad sin determinar') })
    const parts = [
        element('div', { className: 'identity-main' }, [
            element('span', { className: `status-dot status-${state.tone}`, attributes: { 'aria-hidden': 'true' } }),
            element('div', {}, [
                element('div', { className: 'identity-label', text: isReady ? (account ? t('Registrará con la cuenta autorizada') : t('Registrará en nombre de')) : state.label }),
                identity,
            ]),
        ]),
    ]
    if (!isReady && state.key !== 'checking') {
        parts.push(element('a', { className: 'button button-small', attributes: { href: state.key === 'error' ? '/settings#conexion' : '/setup' }, text: state.key === 'error' ? t('Revisar conexión') : t('Completar configuración') }))
    } else if (connection?.balance != null) {
        const cost = Number(connection.costPerDocument)
        const left = cost > 0 ? Math.floor(Number(connection.balance) / cost) : null
        const low = left !== null && left < 20
        parts.push(
            element('a', { className: `identity-balance${low ? ' is-low' : ''}`, attributes: { href: '/settings#saldo', title: t('Saldo y permisos') } }, [
                icon('wallet', { size: 16 }),
                element('span', { text: left === null ? t('{balance} tokens', { balance: connection.balance }) : t('≈ {n} documentos', { n: left.toLocaleString(locale) }) }),
                low ? element('span', { className: 'identity-balance-action', text: t('Añadir saldo') }) : null,
            ])
        )
    }
    strip.replaceChildren(...parts)
    strip.classList.toggle('is-blocked', !isReady && state.key !== 'checking')
}

// ---------- register ----------

function resetRegister() {
    selected = null
    $('register-stage').hidden = false
    $('register-panel').replaceChildren()
}

async function selectFile(file) {
    if (!file) return
    selected = { file, inspection: null }
    $('register-stage').hidden = true
    const panel = $('register-panel')
    panel.replaceChildren(fileCard(file), element('div', { className: 'card' }, [loadingLine(t('Calculando la huella y comprobando la red…'))]))
    try {
        const inspection = await call('POST', '/operator/evidence/inspect', { body: file, type: 'application/pdf' })
        if (selected?.file !== file) return
        selected.inspection = inspection
        renderPrecheck(file, inspection)
    } catch (error) {
        const target = element('p', { className: 'form-error', attributes: { role: 'alert' } })
        panel.replaceChildren(fileCard(file), element('div', { className: 'card' }, [target, button(t('Elegir otro archivo'), resetRegister, { primary: false })]))
        handleError(error, target)
    }
}

function fileCard(file) {
    return element('div', { className: 'file-card' }, [
        element('span', { className: 'file-icon', attributes: { 'aria-hidden': 'true' } }, [icon('file')]),
        element('div', { className: 'file-meta' }, [element('div', { className: 'file-name', text: file.name }), element('div', { className: 'muted small', text: formatBytes(file.size) })]),
        element('button', { className: 'icon-button', attributes: { type: 'button', 'aria-label': t('Quitar el archivo') } }, [icon('close')]),
    ])
}

function loadingLine(text) {
    return element('p', { className: 'loading-line' }, [element('span', { className: 'spinner', attributes: { 'aria-hidden': 'true' } }), document.createTextNode(text)])
}

function checkRow(tone, title, detail, extra = null) {
    return element('li', { className: 'precheck-row' }, [
        element('span', { className: `status-dot status-${tone}`, attributes: { 'aria-hidden': 'true' } }),
        element('div', {}, [element('div', { className: 'precheck-title', text: title }), detail && element('div', { className: 'muted small', text: detail }), extra]),
    ])
}

function renderPrecheck(file, inspection) {
    const rows = [checkRow('success', t('Huella SHA-256 calculada'), null, copyable(inspection.hash, t('huella SHA-256'), shortHash(inspection.hash, 14, 10)))]
    const signature = SIGNATURE_LABEL[inspection.signatureState] ?? inspection.signatureState
    const hashOnly = inspection.stampPolicy === 'hash-only'
    rows.push(
        checkRow(
            hashOnly ? 'warning' : 'success',
            signature,
            hashOnly
                ? inspection.signatureState === 'docmdp-2' || inspection.signatureState === 'locked-2'
                    ? t('Se registrará solo su huella: la firma no admite añadir anotaciones y el sello la invalidaría.')
                    : t('Se registrará solo su huella: la firma no admite cambios.')
                : inspection.signatureState === 'unsigned'
                  ? t('Se añadirá el sello visual con un código QR de verificación.')
                  : t('Se añadirá el sello como actualización incremental: las firmas existentes se conservan.')
        )
    )
    if (inspection.local) {
        rows.push(checkRow('info', t('Ya registrado desde este servicio'), `${inspection.local.fileName} · ${formatDate(inspection.local.createdAt)}`))
    } else if (!inspection.ownChecked) {
        rows.push(checkRow('neutral', t('No se pudo comprobar el registro de tu entidad'), t('Se comprobará de nuevo justo antes de enviar nada.')))
    } else if (inspection.own) {
        rows.push(
            checkRow(
                'info',
                inspection.own.parentHash ? t('Tu entidad ya registró este archivo como copia sellada') : t('Tu entidad ya registró este documento'),
                t('Bloque {block} · {date}. No se enviará otra transacción para él.', { block: inspection.own.blockNumber, date: formatUtc(inspection.own.registeredAt) }),
                transactionValue(inspection.own.transactionHash)
            )
        )
    } else {
        rows.push(checkRow('success', t('Tu entidad no lo ha registrado todavía'), null))
    }
    if (inspection.entities !== null) {
        const others = inspection.entities - (inspection.own ? 1 : 0)
        if (others > 0) rows.push(checkRow('info', others === 1 ? t('Registrado también por {n} otra entidad', { n: others }) : t('Registrado también por {n} otras entidades', { n: others }), t('Cada entidad puede registrar el mismo documento por su cuenta: no impide tu registro.')))
    }
    const markers = inspection.priorStamp.markers
    if (markers.length > 0) {
        rows.push(
            checkRow(
                'warning',
                markers.length === 1 ? t('El PDF ya lleva un sello ISBE') : t('El PDF ya lleva {n} sellos ISBE', { n: markers.length }),
                t('Un sello visual se puede copiar o falsificar: por sí solo no prueba nada. Así lo respalda la red:'),
                element('ul', { className: 'marker-list' }, markers.map((marker) => {
                    const [label, tone, explanation] = MARKER_BACKING[marker.backing] ?? MARKER_BACKING.unchecked
                    return element('li', {}, [badge([label, tone]), element('span', { className: 'muted small', text: ' ' + t('Página {page}. {explanation}', { page: marker.page, explanation }) })])
                }))
            )
        )
    }
    if (inspection.priorStamp.modifiedAfterStamp) {
        rows.push(checkRow('danger', t('Modificado después de sellarse'), t('Una versión anterior de este archivo es una copia sellada registrada, pero este archivo no: se cambió después del sellado.')))
    }

    const actions = element('div', { className: 'actions' })
    const plan = inspection.plan
    const blocked = !ready && plan !== 'already-processed'
    if (plan === 'already-processed') {
        actions.append(
            element('a', { className: 'button', attributes: { href: '#/documentos' }, text: t('Ver en Documentos registrados') }),
            verifyLink(inspection.hash),
        )
    } else if (plan === 'needs-decision') {
        actions.append(
            button(t('Registrar sin añadir otro sello'), (node) => register(file, 'keep-existing', node), { accent: true }),
            button(t('Añadir otro sello'), (node) => register(file, 'add-another', node), { primary: false }),
        )
    } else {
        actions.append(button(plan === 'already-registered' ? t('Usar el registro existente') : t('Registrar documento'), (node) => register(file, 'auto', node), { accent: true }))
    }
    actions.append(button(t('Elegir otro archivo'), resetRegister, { primary: false }))
    for (const node of actions.querySelectorAll('button')) if (blocked && node.textContent !== t('Elegir otro archivo')) node.disabled = true

    const summary = {
        'already-processed': t('Este archivo ya se registró desde este servicio. No hace falta registrarlo de nuevo.'),
        'already-registered': t('Tu entidad ya tiene este documento registrado: se reutiliza ese registro y no se paga otra transacción por él.'),
        'needs-decision': t('Elige si quieres añadir otro sello. No hay una regla definida sobre volver a sellar: decide según el caso.'),
        'register-only': t('Se enviará una transacción con la huella del documento.'),
        'register-and-stamp': t('Se registrará el original, se generará la copia sellada y se registrará también, enlazada al original.'),
    }[plan]

    $('register-panel').replaceChildren(
        fileCard(file),
        element('div', { className: 'card' }, [
            element('h2', { className: 'card-title', text: t('Comprobaciones') }),
            element('ul', { className: 'precheck' }, rows),
            blocked ? callout('warning', t('El servicio todavía no puede registrar documentos. Completa la configuración y vuelve a intentarlo.')) : element('p', { className: 'muted', text: summary }),
            actions,
        ])
    )
    $('register-panel').querySelector('.file-card .icon-button').addEventListener('click', resetRegister)
}

const STEPS = [
    ['hash', t('Huella calculada')],
    ['original', t('Registro del original')],
    ['stamp', t('Sello visual')],
    ['stamped', t('Registro de la copia sellada')],
]

function progress(states) {
    return element(
        'ol',
        { className: 'progress' },
        STEPS.filter(([id]) => states[id] !== 'hidden').map(([id, label]) =>
            element('li', { className: `progress-step is-${states[id] ?? 'waiting'}` }, [
                element('span', { className: 'progress-marker', attributes: { 'aria-hidden': 'true' } }, [states[id] === 'done' ? icon('check', { size: 14 }) : states[id] === 'failed' ? icon('close', { size: 14 }) : null]),
                element('span', { text: label }),
                element('span', { className: 'sr-only', text: { done: t(': completado'), running: t(': en curso'), failed: t(': fallido'), pending: t(': pendiente'), waiting: t(': a la espera'), skipped: t(': no se aplica') }[states[id] ?? 'waiting'] }),
            ])
        )
    )
}

async function register(file, stampMode, node) {
    const panel = $('register-panel')
    const hashOnly = selected?.inspection?.stampPolicy === 'hash-only'
    const running = element('div', { className: 'card' }, [
        element('h2', { className: 'card-title', text: t('Registrando…') }),
        progress({ hash: 'done', original: 'running', stamp: hashOnly || stampMode === 'keep-existing' ? 'hidden' : 'waiting', stamped: hashOnly || stampMode === 'keep-existing' ? 'hidden' : 'waiting' }),
        element('p', { className: 'muted small', text: t('Puede tardar hasta un minuto: se espera la confirmación de la red.') }),
    ])
    if (node) node.disabled = true
    panel.replaceChildren(fileCard(file), running)
    try {
        const { evidence, warnings } = await call('POST', `/operator/evidence?fileName=${encodeURIComponent(file.name)}&stampMode=${stampMode}`, { body: file, type: 'application/pdf' })
        renderResult(file, evidence, warnings)
    } catch (error) {
        const target = element('p', { className: 'form-error', attributes: { role: 'alert' } })
        panel.replaceChildren(fileCard(file), element('div', { className: 'card' }, [target, element('div', { className: 'actions' }, [button(t('Volver'), () => renderPrecheck(file, selected.inspection), { primary: false })])]))
        handleError(error, target)
    }
}

function stepStates(evidence) {
    const { original, stamped } = evidence
    const of = (registration) => (registration === null ? 'waiting' : registration.status === 'registered' ? 'done' : registration.status === 'failed' ? 'failed' : 'pending')
    const skipped = evidence.stampStatus === 'skipped'
    return {
        hash: 'done',
        original: of(original),
        stamp: skipped ? 'hidden' : evidence.stampStatus === 'stamped' ? 'done' : original.status === 'registered' ? 'pending' : 'waiting',
        stamped: skipped ? 'hidden' : of(stamped),
    }
}

function renderResult(file, evidence, warnings) {
    const [title, tone] = stateOf(evidence)
    const original = evidence.original
    const headline = {
        success: original.alreadyRegistered ? t('Documento ya registrado por tu entidad') : t('Documento registrado'),
        warning: t('Registro en curso'),
        danger: t('El registro no se completó'),
    }[tone]
    const card = element('div', { className: `card result-card result-${tone}` }, [
        element('div', { className: 'result-header' }, [
            element('span', { className: `result-icon result-icon-${tone}`, attributes: { 'aria-hidden': 'true' } }, [icon(tone === 'success' ? 'check' : tone === 'danger' ? 'close' : 'refresh')]),
            element('div', {}, [element('h2', { text: headline }), element('p', { className: 'muted', text: evidence.fileName }), badge([title, tone])]),
        ]),
        progress(stepStates(evidence)),
        details([
            original.registeredAt && [t('Fecha del bloque'), formatUtc(original.registeredAt)],
            original.blockNumber && [t('Bloque'), original.blockNumber],
            [t('Transacción'), transactionValue(original.transactionHash)],
            issuerRow(evidence),
            [t('Huella del original'), copyable(original.hash, t('huella del original'), shortHash(original.hash, 14, 10))],
            evidence.stamped && [t('Huella de la copia sellada'), copyable(evidence.stamped.hash, t('huella de la copia sellada'), shortHash(evidence.stamped.hash, 14, 10))],
        ]),
    ])
    const failure = original.status === 'failed' ? original.lastError : evidence.stamped?.status === 'failed' ? evidence.stamped.lastError : null
    if (failure) card.append(callout('danger', t('Motivo: {reason}', { reason: translateText(failure) })))
    for (const code of warnings) card.append(callout(code === 'stamped-failed' || code === 'original-failed' ? 'danger' : 'info', WARNING[code] ?? code))
    const actions = element('div', { className: 'actions' })
    if (isStampedAvailable(evidence)) {
        actions.append(button(t('Descargar PDF sellado'), (node) => act(node, null, () => download(`/operator/evidence/${evidence.stamped.hash}/pdf`, stampedName(evidence.fileName))), { glyph: 'download' }))
    }
    actions.append(
        button(t('Descargar original'), (node) => act(node, null, () => download(`/operator/evidence/${original.hash}/pdf`, evidence.fileName)), { primary: !isStampedAvailable(evidence), glyph: 'download' }),
        verifyLink(isStampedAvailable(evidence) ? evidence.stamped.hash : original.hash),
        button(t('Registrar otro documento'), resetRegister, { primary: false })
    )
    card.append(actions)
    loadRecent()
    $('register-panel').replaceChildren(fileCard(file), card)
    $('register-panel').querySelector('.file-card .icon-button').addEventListener('click', resetRegister)
    card.querySelector('h2').focus?.()
}

// ---------- recent documents (side column) ----------

async function loadRecent() {
    const list = $('recent-list')
    try {
        const { items } = await call('GET', '/operator/evidence?limit=5&offset=0')
        if (items.length === 0) {
            list.replaceChildren(element('li', { className: 'recent-empty hint', text: t('Aquí verás los últimos documentos que registres.') }))
            return
        }
        list.replaceChildren(
            ...items.map((evidence) => {
                const [label, tone] = stateOf(evidence)
                const item = element('button', { className: 'recent-item', attributes: { type: 'button' } }, [
                    element('span', { className: `status-dot status-${tone}`, attributes: { 'aria-hidden': 'true' } }),
                    element('span', { className: 'recent-text' }, [element('span', { className: 'recent-name', text: evidence.fileName }), element('span', { className: 'hint', text: `${label} · ${formatDate(evidence.original.registeredAt ?? evidence.createdAt)}` })]),
                ])
                item.addEventListener('click', () => openDetail(evidence))
                return element('li', {}, [item])
            })
        )
    } catch (error) {
        handleError(error, null)
    }
}

// ---------- documents ----------

// ---------- publication reach ----------

/**
 * Why a published file cannot be downloaded by whoever verifies it, or null when it can.
 * Publishing only marks the file here: verifiers find this service through the public URL
 * declared in the Service DID that registered the evidence.
 */
function unreachableReason(evidence) {
    if (isLinkOnly(evidence)) return t('Registrado con una cuenta autorizada (ROLE): sin Service DID, el verificador de ISBE no puede encontrar este servicio ni ofrecer el archivo. Solo se descarga con su enlace directo (Configuración › Sello y publicación).')
    // Registered through a Service DID while the service now uses an account: not checked from here.
    if (reach?.mode === 'role') return t('Registrado con un Service DID, pero el servicio usa ahora una cuenta autorizada (ROLE): no se puede comprobar si ese Service DID declara la dirección pública.')
    return reachReason(reach?.state ?? 'unknown')
}

/** Null only when verifiers can reach the files; any unexpected state counts as unknown. */
function reachReason(state) {
    if (state === 'reachable') return null
    return {
        'no-service-did': t('Sin Service DID, quien verifica no puede encontrar la dirección pública de este servicio.'),
        'no-public-url': t('Falta la URL pública del servicio: configúrala en Configuración › Sello y publicación.'),
        'not-declared': t('El Service DID todavía no declara la URL pública del servicio: declárala en Configuración › Sello y publicación.'),
        unknown: reach?.detail
            ? t('No se pudo comprobar si quien verifica puede llegar a este servicio ({reason}). Se vuelve a comprobar en unos segundos.', { reason: translateText(reach.detail) })
            : t('No se pudo comprobar si quien verifica puede llegar a este servicio. Se vuelve a comprobar en unos segundos.'),
    }[state] ?? t('No se pudo comprobar si quien verifica puede llegar a este servicio. Se vuelve a comprobar en unos segundos.')
}

/**
 * Attributed to an account (ROLE): no Service DID can declare where this service is, so the
 * verifier never offers the file. The public endpoint still serves it to whoever has the link.
 */
function isLinkOnly(evidence) {
    return Boolean(evidence.issuerAccount)
}

function isPublished(evidence) {
    return Boolean(evidence.original.publishedAt || evidence.stamped?.publishedAt)
}

/** Above the list: published files on this page that nobody outside can download. */
function renderPublicationNotice(items) {
    const unreachable = items.filter((evidence) => isPublished(evidence) && unreachableReason(evidence) !== null)
    if (unreachable.length === 0) return $('publication-notice').replaceChildren()
    const reasons = [...new Set(unreachable.map(unreachableReason))]
    // A ROLE record never becomes discoverable; anything else is fixed in the settings.
    const fixable = unreachable.some((evidence) => !isLinkOnly(evidence))
    $('publication-notice').replaceChildren(
        callout(fixable ? 'warning' : 'info', fixable ? t('Hay archivos publicados que quien verifica todavía no puede descargar.') : t('Hay archivos publicados que el verificador de ISBE no puede ofrecer.'), [
            ...reasons.map((reason) => element('p', { className: 'small', text: reason })),
            fixable
                ? element('p', { className: 'small', text: t('Siguen marcados como publicados: estarán disponibles en cuanto el problema se resuelva. Su evidencia en la red no se ve afectada.') })
                : element('p', { className: 'small', text: t('Su evidencia en la red no se ve afectada.') }),
            fixable ? element('a', { attributes: { href: '/settings#documentos' }, text: t('Revisar la dirección pública') }) : null,
        ])
    )
}

async function loadReach() {
    try {
        reach = await call('GET', '/operator/publication-reach')
    } catch (error) {
        reach = { state: 'unknown', mode: null, detail: error instanceof Error ? error.message : null }
    }
}

let reachTimer = null

/** An unknown answer is checked again shortly, without reloading the list. */
function recheckReachLater(items) {
    clearTimeout(reachTimer)
    if (reach?.state !== 'unknown' || !items.some(isPublished)) return
    reachTimer = setTimeout(async () => {
        await loadReach()
        if (!$('view-documents').hidden) loadDocuments()
    }, REACH_RETRY_MS)
}

async function loadDocuments() {
    clearTimeout(refreshTimer)
    const error = $('documents-error')
    showMessage(error, '')
    try {
        const [page] = await Promise.all([call('GET', `/operator/evidence?limit=${PAGE_SIZE}&offset=${offset}`), loadReach()])
        renderPublicationNotice(page.items)
        renderDocuments(page)
        recheckReachLater(page.items)
        if (page.items.some(isUnfinished) && !$('view-documents').hidden) refreshTimer = setTimeout(loadDocuments, AUTO_REFRESH_MS)
    } catch (failure) {
        handleError(failure, error)
    }
}

function renderDocuments({ items, total }) {
    const list = $('documents-list')
    $('pager').hidden = total <= PAGE_SIZE
    if (total === 0) {
        list.replaceChildren(
            element('div', { className: 'empty-state' }, [
                element('span', { className: 'empty-icon', attributes: { 'aria-hidden': 'true' } }, [icon('file', { size: 48 })]),
                element('h2', { text: t('Todavía no hay documentos registrados') }),
                element('p', { className: 'muted', text: t('Cuando registres un PDF aparecerá aquí, con su estado y su evidencia en la red.') }),
                element('a', { className: 'button', attributes: { href: '#' }, text: t('Registrar documento') }),
            ])
        )
        return
    }
    const first = offset + 1
    $('page-info').textContent = t('{first}–{last} de {total}', { first, last: offset + items.length, total })
    $('previous').disabled = offset === 0
    $('next').disabled = offset + items.length >= total
    list.replaceChildren(
        element('div', { className: 'table-wrapper' }, [
            element('table', { className: 'documents-table' }, [
                element('thead', {}, [
                    element('tr', {}, [
                        [t('Documento'), ''],
                        [t('Estado'), ''],
                        [t('Atribución'), 'col-optional'],
                        [t('Fecha de registro'), 'col-optional'],
                        [t('Transacción'), 'col-optional'],
                        [t('Acciones'), 'col-actions sr-only-text'],
                    ].map(([title, className]) => element('th', { className, attributes: { scope: 'col' } }, [className.includes('sr-only-text') ? element('span', { className: 'sr-only', text: title }) : document.createTextNode(title)]))),
                ]),
                element('tbody', {}, items.map(renderRow)),
            ]),
        ])
    )
}

function renderRow(evidence) {
    const original = evidence.original
    const nameButton = element('button', { className: 'link-button file-name', text: evidence.fileName, attributes: { type: 'button' } })
    nameButton.addEventListener('click', () => openDetail(evidence))
    const publishedOriginal = Boolean(original.publishedAt)
    const publishedStamped = Boolean(evidence.stamped?.publishedAt)
    const publishedLabel = publishedOriginal && publishedStamped ? t('Publicado: original y sellado') : publishedOriginal ? t('Publicado: original') : publishedStamped ? t('Publicado: sellado') : null
    const unreachable = publishedLabel ? unreachableReason(evidence) : null
    const publication = publishedLabel && element('div', { className: 'small publication-state' }, [
        unreachable
            ? element('span', { className: 'badge badge-warning', text: `${publishedLabel} · ${isLinkOnly(evidence) ? t('solo con enlace directo') : t('no accesible')}`, attributes: { title: unreachable } })
            : badge([publishedLabel, 'info']),
        unreachable ? element('span', { className: 'sr-only', text: unreachable }) : null,
    ])
    return element('tr', {}, [
        element('td', {}, [
            nameButton,
            element('div', { className: 'muted small', text: t('Subido {date}', { date: formatDate(evidence.createdAt) }) }),
            publication,
        ]),
        element('td', {}, [badge(stateOf(evidence)), original.alreadyRegistered ? element('div', { className: 'muted small', text: t('Ya existía en la red') }) : null]),
        element('td', { className: 'col-optional small' }, [
            evidence.issuerDid
                ? element('span', { text: shortDid(evidence.issuerDid), attributes: { title: evidence.issuerDid } })
                : evidence.issuerAccount
                  ? element('span', { text: shortHash(evidence.issuerAccount, 8, 6), attributes: { title: t('Cuenta autorizada (ROLE): {account}', { account: evidence.issuerAccount }) } })
                  : element('span', { className: 'muted', text: '—' }),
        ]),
        element('td', { className: 'col-optional small', text: original.registeredAt ? formatDate(original.registeredAt) : '—', attributes: original.registeredAt ? { title: formatUtc(original.registeredAt) } : {} }),
        element('td', { className: 'col-optional small' }, [original.transactionHash ? copyable(original.transactionHash, t('transacción'), shortHash(original.transactionHash, 8, 6)) : element('span', { className: 'muted', text: '—' })]),
        element('td', { className: 'col-actions' }, [rowMenu(evidence)]),
    ])
}

/** Secondary actions behind a three-dot menu; only actions that really work are shown. */
function rowMenu(evidence) {
    const items = [
        { label: t('Ver detalle'), glyph: 'file', run: () => openDetail(evidence) },
        { label: t('Verificar evidencia'), glyph: 'search', run: () => (location.hash = `#/verificar?hash=${isStampedAvailable(evidence) ? evidence.stamped.hash : evidence.original.hash}`) },
        null,
        { label: t('Descargar original'), glyph: 'download', run: () => download(`/operator/evidence/${evidence.original.hash}/pdf`, evidence.fileName) },
    ]
    if (isStampedAvailable(evidence)) items.push({ label: t('Descargar sellado'), glyph: 'download', run: () => download(`/operator/evidence/${evidence.stamped.hash}/pdf`, stampedName(evidence.fileName)) })
    // Publication is off by default; each file is offered on the public endpoint on its own.
    items.push(null)
    for (const [registration, publish, unpublish] of [
        [evidence.original, t('Publicar original'), t('Despublicar original')],
        [evidence.stamped, t('Publicar sellado'), t('Despublicar sellado')],
    ]) {
        if (registration?.status !== 'registered') continue
        const published = Boolean(registration.publishedAt)
        // Still allowed: it takes effect once the public address is declared.
        const label = published
            ? unpublish
            : isLinkOnly(evidence)
              ? `${publish} (${t('solo con enlace directo')})`
              : unreachableReason(evidence) === null
                ? publish
                : `${publish} (${t('aún no accesible desde fuera')})`
        items.push({ label, glyph: published ? 'close' : 'external', run: () => setPublication(registration.hash, !published) })
    }
    const retry = failedHash(evidence)
    if (retry) items.push(null, { label: t('Reintentar registro'), glyph: 'refresh', run: () => retryRegistration(retry) })
    return menuButton(items, t('Acciones de {name}', { name: evidence.fileName }), (error) => handleError(error, $('documents-error')))
}

async function setPublication(hash, published) {
    await call('PUT', `/operator/evidence/${hash}/publication`, { json: { published } })
    await loadDocuments()
}

async function retryRegistration(hash) {
    await call('POST', `/operator/evidence/${hash}/retry`)
    await loadDocuments()
}

function publicationValue(evidence, registration) {
    if (!registration.publishedAt) return t('No publicado')
    const since = t('Publicado desde {date}', { date: formatUtc(registration.publishedAt) })
    const reason = unreachableReason(evidence)
    if (reason === null) return since
    return element('span', {}, [element('span', { text: since }), element('span', { className: 'publication-warning', text: isLinkOnly(evidence) ? reason : `${t('No accesible para quien verifica.')} ${reason}` })])
}

function registrationBlock(title, registration, hashLabel, evidence) {
    if (!registration) return null
    return element('section', { className: 'detail-section' }, [
        element('h3', { text: title }),
        details([
            [t('Estado'), badge({ registered: [t('Registrado'), 'success'], pending: [t('Pendiente'), 'warning'], draft: [t('Preparando'), 'neutral'], failed: [t('Fallido'), 'danger'] }[registration.status] ?? [registration.status, 'neutral'])],
            [t('Huella'), copyable(registration.hash, hashLabel, shortHash(registration.hash, 14, 10))],
            registration.parentHash && [t('Deriva de'), copyable(registration.parentHash, t('huella del original'), shortHash(registration.parentHash, 14, 10))],
            [t('Transacción'), transactionValue(registration.transactionHash)],
            registration.blockNumber && [t('Bloque'), registration.blockNumber],
            registration.registeredAt && [t('Fecha del bloque'), formatUtc(registration.registeredAt)],
            registration.signer && [t('Firmado por'), copyable(registration.signer, t('cuenta firmante'), shortHash(registration.signer, 8, 6))],
            [t('Publicación'), publicationValue(evidence, registration)],
            registration.lastError && registration.status !== 'registered' && [t('Último error'), translateText(registration.lastError)],
        ]),
    ])
}

function openDetail(evidence) {
    const dialog = $('detail')
    $('detail-title').textContent = evidence.fileName
    const parts = [
        element('div', { className: 'detail-badges' }, [badge(stateOf(evidence))]),
        details([
            issuerRow(evidence) ?? [t('Entidad'), '—'],
            [t('Subido'), formatUtc(evidence.createdAt)],
            [t('Firma del PDF'), SIGNATURE_LABEL[evidence.signatureState] ?? evidence.signatureState],
        ]),
        evidence.stampSkipReason && callout('info', SKIP_REASON[evidence.stampSkipReason] ?? evidence.stampSkipReason),
        registrationBlock(t('PDF original'), evidence.original, t('huella del original'), evidence),
        registrationBlock(t('Copia sellada'), evidence.stamped, t('huella de la copia sellada'), evidence),
        element('div', { className: 'actions' }, [verifyLink(isStampedAvailable(evidence) ? evidence.stamped.hash : evidence.original.hash)]),
    ]
    $('detail-body').replaceChildren(...parts.filter(Boolean))
    dialog.querySelector('.actions a')?.addEventListener('click', () => dialog.close())
    if (typeof dialog.showModal === 'function') dialog.showModal()
    else dialog.setAttribute('open', '')
}

// ---------- verify ----------

function showVerifyTab(which) {
    const file = which === 'file'
    $('verify-tab-file').classList.toggle('is-active', file)
    $('verify-tab-hash').classList.toggle('is-active', !file)
    $('verify-tab-file').setAttribute('aria-selected', String(file))
    $('verify-tab-hash').setAttribute('aria-selected', String(!file))
    $('verify-file-panel').hidden = !file
    $('verify-hash-panel').hidden = file
}

async function verifyFile(file, pageIndex = 0) {
    if (!file) return
    $('verify-result').replaceChildren(loadingLine(t('Calculando la huella de «{name}» y consultando la red…', { name: file.name })))
    try {
        const [response] = await Promise.all([request('POST', `/operator/verify?page=${pageIndex}&pageLength=${VERIFY_PAGE}`, { body: file, type: 'application/octet-stream' }), loadReach()])
        renderVerification(await response.json(), response.ok, { file })
    } catch (error) {
        const target = element('p', { className: 'form-error', attributes: { role: 'alert' } })
        $('verify-result').replaceChildren(target)
        handleError(error, target)
    }
}

async function verifyHash(hash, pageIndex = 0) {
    const value = hash.trim().toLowerCase()
    if (!/^0x[0-9a-f]{64}$/.test(value)) {
        $('verify-result').replaceChildren(callout('warning', t('Escribe la huella completa: 0x seguido de 64 caracteres hexadecimales.')))
        return
    }
    $('verify-result').replaceChildren(loadingLine(t('Consultando la red…')))
    try {
        const [response] = await Promise.all([request('GET', `/operator/verify/${value}?page=${pageIndex}&pageLength=${VERIFY_PAGE}`), loadReach()])
        renderVerification(await response.json(), response.ok, { hash: value })
    } catch (error) {
        const target = element('p', { className: 'form-error', attributes: { role: 'alert' } })
        $('verify-result').replaceChildren(target)
        handleError(error, target)
    }
}

function recordCard(record, index) {
    const kind = record.parentHash ? t('Copia sellada') : t('Documento original')
    const parent = record.parent
    return element('article', { className: 'record-card' }, [
        element('header', { className: 'record-header' }, [
            element('span', { className: 'record-index', text: t('Registro {n}', { n: index }) }),
            badge([kind, record.parentHash ? 'info' : 'neutral']),
            record.own ? badge([record.ownerKind === 'account' ? t('Este servicio') : t('Tu entidad'), 'success']) : null,
        ]),
        details([
            record.ownerKind === 'account'
                ? [t('Cuenta autorizada'), copyable(record.account, t('cuenta autorizada'), shortHash(record.account, 10, 6))]
                : [t('Entidad'), record.did ? copyable(record.did, t('DID de la entidad'), shortDid(record.did)) : copyable(record.didBytes32, t('DID de la entidad (bytes32)'), shortHash(record.didBytes32, 12, 6))],
            [t('Fecha del bloque'), formatUtc(record.registeredAt)],
            [t('Bloque'), record.blockNumber],
            [t('Firmante'), copyable(record.signer, t('cuenta firmante'), shortHash(record.signer, 8, 6))],
            [t('Transacción'), record.transactionHash ? transactionValue(record.transactionHash) : element('span', { className: 'muted small', text: t('No localizada: el nodo no sirve los eventos de la red (el registro sigue siendo válido)') })],
        ]),
        parent &&
            element('div', { className: 'record-parent' }, [
                element('h4', { text: t('Documento original del que deriva') }),
                parent.record
                    ? details([
                          [t('Huella del original'), element('span', { className: 'inline-values' }, [copyable(parent.hash, t('huella del original'), shortHash(parent.hash, 14, 10)), element('a', { className: 'icon-link', attributes: { href: `#/verificar?hash=${parent.hash}`, title: t('Verificar el original') } }, [icon('search', { size: 15, label: t('Verificar el original') })])])],
                          [t('Registrado'), t('{date} · bloque {block}', { date: formatUtc(parent.record.registeredAt), block: parent.record.blockNumber })],
                          [t('Transacción'), parent.record.transactionHash ? transactionValue(parent.record.transactionHash) : t('No localizada')],
                      ])
                    : callout('warning', record.ownerKind === 'account' ? t('La huella original {hash} no consta registrada por esta cuenta.', { hash: shortHash(parent.hash) }) : t('La huella original {hash} no consta registrada por esta entidad.', { hash: shortHash(parent.hash) })),
            ]),
    ])
}

function renderVerification(report, ok, source) {
    const target = $('verify-result')
    if (!ok) {
        target.replaceChildren(callout('danger', report.message ? t('No se pudo consultar la red: {message}', { message: translateText(report.message) }) : t('No se pudo consultar la red.'), [element('a', { attributes: { href: '/settings#conexion' }, text: t('Revisar la conexión') })]))
        return
    }
    const parts = [
        element('div', { className: 'verify-hash' }, [element('span', { className: 'muted small', text: source.file ? t('Huella de «{name}»', { name: source.file.name }) : t('Huella consultada') }), copyable(report.hash, t('huella'), report.hash)]),
    ]
    if (report.total === 0) {
        parts.push(
            element('div', { className: 'card verify-empty' }, [
                element('h2', { text: t('No consta ninguna evidencia de esta huella') }),
                element('p', { className: 'muted', text: t('Ninguna entidad ha registrado estos bytes exactos en esta red. Puede deberse a que:') }),
                element('ul', { className: 'muted' }, [
                    element('li', { text: t('el archivo se modificó o se guardó de nuevo (un simple «Guardar como» cambia la huella);') }),
                    element('li', { text: t('es la copia sellada y lo registrado era el original, o al revés: prueba con el otro archivo;') }),
                    element('li', { text: t('se registró en otro entorno (PRE o PRO) distinto al conectado;') }),
                    element('li', { text: t('su registro aún no está confirmado.') }),
                ]),
            ])
        )
    } else {
        parts.push(
            element('h2', { className: 'verify-title', text: report.total === 1 ? t('Registrado por 1 entidad') : t('Registrado por {n} entidades', { n: report.total }) }),
            element('p', { className: 'muted small', text: t('Cada entidad registra el documento por su cuenta: cada registro es una evidencia independiente.') }),
            ...report.records.map((record, index) => recordCard(record, report.pageIndex * report.pageLength + index + 1))
        )
        const pages = Math.ceil(report.total / report.pageLength)
        if (pages > 1) {
            const go = (page) => (source.file ? verifyFile(source.file, page) : verifyHash(report.hash, page))
            const pager = element('nav', { className: 'pager', attributes: { 'aria-label': t('Páginas de registros') } }, [
                button(t('Anteriores'), () => go(report.pageIndex - 1), { primary: false, small: true }),
                element('span', { className: 'muted small', text: t('Página {page} de {pages}', { page: report.pageIndex + 1, pages }) }),
                button(t('Siguientes'), () => go(report.pageIndex + 1), { primary: false, small: true }),
            ])
            pager.querySelectorAll('button')[0].disabled = report.pageIndex === 0
            pager.querySelectorAll('button')[1].disabled = report.pageIndex + 1 >= pages
            parts.push(pager)
        }
    }
    if (report.local) {
        const local = report.local
        parts.push(
            element('section', { className: 'card local-card' }, [
                element('h3', { text: t('En este servicio') }),
                details([
                    [t('Documento'), local.fileName],
                    [t('Archivo'), local.kind === 'original' ? t('PDF original') : t('Copia sellada')],
                    [t('Disponible localmente'), local.availableLocally ? t('Sí') : t('No: el PDF ya no está en este servicio')],
                    [t('Publicación'), local.published ? (reachReason(reach?.state ?? 'unknown') === null ? t('Publicado en el endpoint público') : element('span', {}, [element('span', { text: t('Publicado en el endpoint público') }), element('span', { className: 'publication-warning', text: `${t('No accesible para quien verifica.')} ${reachReason(reach?.state ?? 'unknown')}` })])) : t('No publicado')],
                    local.related && [local.related.kind === 'stamped' ? t('Copia sellada') : t('Original'), element('span', { className: 'inline-values' }, [copyable(local.related.hash, t('huella relacionada'), shortHash(local.related.hash, 12, 8)), element('a', { className: 'icon-link', attributes: { href: `#/verificar?hash=${local.related.hash}`, title: t('Verificar') } }, [icon('search', { size: 15, label: t('Verificar') })])])],
                ]),
                element('p', { className: 'muted small', text: t('Que un documento no esté publicado o disponible aquí no afecta a su evidencia en la red.') }),
            ])
        )
    }
    target.replaceChildren(...parts)
}

// ---------- wiring ----------

function wire() {
    $('dropzone-icon').append(icon('upload', { size: 48 }))
    $('detail-close').append(icon('close'))
    $('detail-close').addEventListener('click', () => $('detail').close())
    $('detail').addEventListener('click', (event) => {
        if (event.target === $('detail')) $('detail').close()
    })

    const input = $('file')
    input.addEventListener('change', () => {
        if (input.files?.[0]) selectFile(input.files[0])
        input.value = ''
    })
    dropTarget($('dropzone'), selectFile)

    const verifyInput = $('verify-file')
    verifyInput.addEventListener('change', () => {
        if (verifyInput.files?.[0]) verifyFile(verifyInput.files[0])
        verifyInput.value = ''
    })
    dropTarget($('verify-dropzone'), verifyFile)
    $('verify-tab-file').addEventListener('click', () => showVerifyTab('file'))
    $('verify-tab-hash').addEventListener('click', () => {
        showVerifyTab('hash')
        $('verify-hash').focus()
    })
    $('verify-hash-panel').addEventListener('submit', (event) => {
        event.preventDefault()
        verifyHash($('verify-hash').value)
    })

    $('refresh').addEventListener('click', loadDocuments)
    $('previous').addEventListener('click', () => {
        offset = Math.max(0, offset - PAGE_SIZE)
        loadDocuments()
    })
    $('next').addEventListener('click', () => {
        offset += PAGE_SIZE
        loadDocuments()
    })
    window.addEventListener('hashchange', route)

    startShell({
        active: 'register',
        page: 'ISBE Stamp',
        enter: async (operatorConfig) => {
            config = operatorConfig
            ready = operatorConfig.ready
            onConnection(renderIdentity)
            // First run: the landing page goes straight to the assistant; once configured,
            // straight to Registrar. A link to another view is always honoured.
            const connection = location.hash === '' ? await call('GET', '/operator/connection').catch(() => null) : null
            if (connection &&!connection.ready && connection.connection && !connection.connection.completedAt && connection.connection.checks.find((check) => check.id === 'access')?.state === 'missing') {
                location.href = '/setup'
                return
            }
            route()
        },
        leave: () => {
            clearTimeout(refreshTimer)
            resetRegister()
        },
    })
}

function dropTarget(zone, onFile) {
    zone.addEventListener('dragover', (event) => {
        event.preventDefault()
        zone.classList.add('is-dragging')
    })
    zone.addEventListener('dragleave', () => zone.classList.remove('is-dragging'))
    zone.addEventListener('drop', (event) => {
        event.preventDefault()
        zone.classList.remove('is-dragging')
        const file = event.dataTransfer?.files?.[0]
        if (file) onFile(file)
    })
}

wire()
