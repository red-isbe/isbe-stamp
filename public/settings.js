// Configuración, one section at a time: ISBE connection (as a connector), identity, balance
// and permission, stamp and publication, advanced options. No framework, no inline scripts
// (strict CSP). Every value coming from the API is rendered with textContent, never as markup.

import {
    $,
    CHECK_TITLE,
    act,
    badge,
    button,
    call,
    callout,
    connectionState,
    copyable,
    details,
    element,
    formatUtc,
    icon,
    refreshConnection,
    request,
    settingRows,
    shortHash,
    showMessage,
    signingOptions,
    startShell,
    statusLine,
} from './shell.js'
import { locale, t } from './i18n.js'
import { fundingChooser } from './funding.js'
import { MODE, accountAuthorization, authorizationState, methodPicker, methodTitle, roleRequest } from './authorization.js'

const POLL_MS = 5_000

const SECTIONS = [
    { id: 'conexion', label: t('Conexión ISBE'), glyph: 'plug' },
    { id: 'identidad', label: t('Identidad y firma'), glyph: 'key' },
    { id: 'saldo', label: t('Saldo y permisos'), glyph: 'wallet' },
    { id: 'documentos', label: t('Sello y publicación'), glyph: 'stamp' },
    { id: 'avanzado', label: t('Opciones avanzadas'), glyph: 'sliders' },
]

const POSITIONS = [
    ['top-left', t('Arriba izquierda')],
    ['top-center', t('Arriba centro')],
    ['top-right', t('Arriba derecha')],
    ['bottom-left', t('Abajo izquierda')],
    ['bottom-center', t('Abajo centro')],
    ['bottom-right', t('Abajo derecha')],
]

const SOURCE = {
    env: t('fijado en .env'),
    settings: t('elegido aquí'),
    default: t('por defecto'),
}

/** What the operator can do about a check that does not pass. */
const CHECK_ACTION = {
    access: t('Revisa la URL de acceso (Editar). Si la generaste en el portal de ISBE, comprueba que su clave sigue vigente.'),
    network: t('La URL es de otro entorno o el chain id esperado no es el suyo: corrige uno de los dos.'),
    contract: t('Revisa la dirección del registro de evidencias de este entorno (PRE y PRO tienen direcciones distintas).'),
    'service-did': t('Complétalo en el asistente de configuración, paso «Autorización».'),
    'key-binding': t('La clave del Service DID ya no es la de este servicio: registra uno nuevo para esta clave desde el asistente.'),
    entity: t('Fija DID_NETWORK en .env con la red del DID de tu entidad.'),
    role: t('Pide a ISBE el permiso de registro para la cuenta de Stamp: la solicitud está lista en «Saldo y permisos».'),
    balance: t('Añade saldo desde «Saldo y permisos».'),
    registry: t('Revisa el motivo; si persiste, contacta con soporte de ISBE con este mensaje.'),
}

const STATE_TONE = { ok: 'success', missing: 'warning', waiting: 'warning', error: 'danger', blocked: 'neutral' }

let status = null
let stamp = null
let identity = null
let identityFailed = false
let publicEndpoint = null
let endpointCheck = null
let identityTimer = null
/** Set when this page sent the Service DID update, so the outcome is announced where it was sent. */
let declarationSent = false
let fundingTimer = null
let previewUrl = null
let logoUrl = null
let editingAccess = false
let fundingOpen = false
/** Funding option chosen in «Añadir saldo»; null: the default for the method in use. */
let fundingMethod = null

// ---------- navigation ----------

function currentSection() {
    const id = location.hash.slice(1)
    return SECTIONS.some((section) => section.id === id) ? id : 'conexion'
}

function renderSubnav() {
    const active = currentSection()
    $('subnav').replaceChildren(
        ...SECTIONS.map((section) =>
            element('a', { className: `subnav-item${section.id === active ? ' is-active' : ''}`, attributes: { href: `#${section.id}`, ...(section.id === active ? { 'aria-current': 'page' } : {}) } }, [
                icon(section.glyph, { size: 17 }),
                element('span', { text: section.label }),
                section.id === 'saldo' && status && checkOf('balance').state === 'missing' ? element('span', { className: 'subnav-dot', attributes: { title: t('Saldo bajo') } }) : null,
            ])
        )
    )
    // On narrow screens the sections are a horizontal strip: keep the current one in view.
    const strip = $('subnav')
    const current = strip.querySelector('.is-active')
    if (current && strip.scrollWidth > strip.clientWidth) strip.scrollLeft = current.offsetLeft - strip.offsetLeft - 16
}

function showSection({ focus = false } = {}) {
    const active = currentSection()
    for (const section of SECTIONS) $(`group-${section.id}`).hidden = section.id !== active
    renderSubnav()
    if (focus) $(`${active}-title`)?.focus()
}

// ---------- connection (connector) ----------

function checkOf(id) {
    return status?.checks.find((check) => check.id === id) ?? { id, state: 'blocked', detail: '' }
}

async function loadStatus({ recheck = false } = {}) {
    if (recheck) renderConnector(true)
    render(await call('GET', '/setup/api/status'))
    if (recheck) await refreshConnection()
}

function render(next) {
    status = next
    renderConnector(false)
    renderAccess()
    renderChecks()
    renderIdentityGroup()
    renderBalance()
    renderFunding()
    renderPermission()
    renderEnvironment()
    renderSubnav()
}

function renderConnector(checking) {
    const state = checking ? { key: 'checking', label: t('Comprobando conexión'), tone: 'neutral' } : connectionState(status, status?.ready)
    const description = {
        pending: t('Todavía no está configurado. El asistente te guía en unos minutos.'),
        incomplete: t('Faltan pasos para poder registrar documentos.'),
        checking: t('Comprobando la red, el contrato, la identidad y los permisos…'),
        connected: t('Registra y verifica documentos en nombre de tu entidad.'),
        'no-permission': t('La conexión funciona, pero la cuenta del servicio aún no tiene permiso para registrar (HASH_TIMESTAMP_ROLE). Puedes verificar documentos.'),
        error: t('No se puede usar la red ahora mismo. Los registros pendientes se reanudan solos cuando vuelva.'),
    }[state.key]
    const failing = (status?.checks ?? []).find((check) => check.state === 'error' || check.state === 'missing' || check.state === 'waiting')
    const actions = element('div', { className: 'connector-actions' }, [
        button(t('Comprobar'), (node) => act(node, $('access-error'), () => loadStatus({ recheck: true })), { primary: false, small: true, glyph: 'refresh' }),
    ])
    if (!status?.ready && state.key !== 'checking') actions.append(element('a', { className: 'button button-small', attributes: { href: '/setup' }, text: state.key === 'pending' ? t('Configurar') : t('Abrir el asistente') }))
    $('connector').replaceChildren(
        element('div', { className: 'connector-header' }, [
            element('span', { className: `connector-icon tone-${state.tone}`, attributes: { 'aria-hidden': 'true' } }, [icon('plug')]),
            element('div', { className: 'connector-title' }, [
                element('div', { className: 'connector-name' }, [
                    element('h3', { text: t('Red ISBE') }),
                    element('span', { className: `pill pill-${state.tone}` }, [element('span', { className: `status-dot status-${state.tone}${checking ? ' is-pulsing' : ''}`, attributes: { 'aria-hidden': 'true' } }), document.createTextNode(state.label)]),
                ]),
                element('p', { className: 'connector-description', text: description }),
            ]),
            actions,
        ]),
        failing && !checking && state.key !== 'connected'
            ? element('div', { className: 'connector-issue' }, [
                  element('strong', { text: CHECK_TITLE[failing.id] }),
                  element('span', { text: failing.detail }),
                  CHECK_ACTION[failing.id] && element('span', { className: 'muted', text: CHECK_ACTION[failing.id] }),
              ])
            : null
    )
}

function renderChecks() {
    const checks = status.checks
    const passed = checks.filter((check) => check.state === 'ok').length
    $('checks-summary').textContent = t('{passed} de {total} correctas', { passed, total: checks.length })
    $('check-list').replaceChildren(
        ...checks.map((check) =>
            element('li', { className: `check-item check-${check.state}` }, [
                element('span', { className: `status-dot status-${STATE_TONE[check.state]}`, attributes: { 'aria-hidden': 'true' } }),
                element('div', {}, [
                    element('span', { className: 'check-title', text: CHECK_TITLE[check.id] ?? check.id }),
                    element('span', { className: 'sr-only', text: `: ${{ ok: t('correcto'), missing: t('pendiente'), waiting: t('esperando a la red'), error: t('error'), blocked: t('sin comprobar') }[check.state]}` }),
                    check.state !== 'blocked' && check.detail && element('span', { className: 'check-detail', text: check.detail }),
                    (check.state === 'error' || check.state === 'missing') && CHECK_ACTION[check.id] && element('span', { className: 'check-action', text: CHECK_ACTION[check.id] }),
                ]),
            ])
        )
    )
}

function renderAccess() {
    const { access } = status
    $('access-view').hidden = editingAccess
    $('access-form').hidden = !editingAccess
    $('edit-access').hidden = editingAccess || (access.locked.rpcUrl && access.locked.contractAddress && access.locked.chainId)
    $('edit-access').textContent = access.rpcUrl ? t('Editar') : t('Configurar')
    const locked = (field) => (access.locked[field] ? ` · ${t('fijado en .env')}` : '')
    $('access-view').replaceChildren(
        settingRows([
            [t('URL de acceso RPC'), access.rpcUrl ? element('span', { className: 'masked' }, [element('code', { text: access.rpcUrl }), element('span', { className: 'hint', text: `${t('Oculta por seguridad')}${locked('rpcUrl')}` })]) : element('span', { className: 'muted', text: t('Sin configurar') })],
            [t('Registro de evidencias'), access.contractAddress ? copyable(access.contractAddress, t('dirección del registro de evidencias')) : element('span', { className: 'muted', text: t('Sin configurar') }), locked('contractAddress').slice(3) || null],
            ['Chain id', access.chainId ? String(access.chainId) : access.expectedChainId ? t('{chainId} (esperado)', { chainId: access.expectedChainId }) : '—', access.expectedChainId ? `${t('Fijado: se rechaza cualquier otra red')}${locked('chainId')}` : t('Sin fijar: recomendable para no mezclar PRE y PRO')],
            access.validatedAt && [t('Última validación'), formatUtc(access.validatedAt)],
        ])
    )
    $('rpc-url').disabled = access.locked.rpcUrl
    $('rpc-url').placeholder = access.rpcUrl ? t('Guardada: {url}', { url: access.rpcUrl }) : 'https://…'
    if (document.activeElement !== $('contract-address')) $('contract-address').value = access.contractAddress ?? ''
    $('contract-address').disabled = access.locked.contractAddress
    if (document.activeElement !== $('chain-id')) $('chain-id').value = access.expectedChainId ?? ''
    $('chain-id').disabled = access.locked.chainId
    $('access-locked').hidden = !(access.locked.rpcUrl || access.locked.contractAddress || access.locked.chainId)
}

function checkStatus(id, okText = null) {
    const check = checkOf(id)
    return statusLine(STATE_TONE[check.state], check.state === 'blocked' ? t('Sin comprobar todavía') : check.state === 'ok' && okText ? okText : check.detail)
}

// ---------- identity ----------

function renderIdentityGroup() {
    const { key, serviceDid, organisation } = status
    const role = status.mode === MODE.ROLE
    const entity = serviceDid?.entityDid ?? organisation?.entityDid ?? null
    const state = authorizationState(status)
    $('method-view').replaceChildren(
        settingRows([
            [t('Método actual'), methodTitle(status.mode), SOURCE[status.modeSource] ?? null],
            [t('Cuenta firmante'), copyable(key.address, t('cuenta firmante')), role ? t('Las evidencias se atribuyen a esta dirección, sin DID') : t('Firma cada registro y paga sus comisiones')],
            [t('Estado'), statusLine(state.tone, state.label)],
        ])
    )
    $('method-panel').replaceChildren(
        methodPicker(status, {
            name: 'settings-registration-mode',
            // The panel heading already says it.
            legendHidden: true,
            apply: (mode) =>
                act(null, $('method-error'), async () => {
                    render(await call('PUT', '/setup/api/mode', { json: { mode } }))
                    await refreshConnection()
                    act(null, $('public-url-error'), loadIdentity)
                }),
        }),
        ...(role ? accountAuthorization(status, { recheck: (node) => act(node, $('method-error'), () => loadStatus({ recheck: true })) }) : [])
    )
    // Only a Service DID has an entity behind it: an account is never shown as an organisation.
    $('entity-panel').hidden = role
    $('entity-view').replaceChildren(
        ...(role
            ? []
            : [
                  settingRows([
                      [t('DID de la entidad'), entity ? copyable(entity, t('DID de la entidad')) : element('span', { className: 'muted', text: t('Sin determinar') }), t('La organización a la que se atribuyen las evidencias')],
                      ['Service DID', serviceDid ? copyable(serviceDid.text ?? serviceDid.bytes32, 'Service DID', serviceDid.text ?? shortHash(serviceDid.bytes32)) : element('a', { className: 'button button-small', attributes: { href: '/setup#paso-3' }, text: t('Configurar Service DID') }), t('Identidad con la que firma este servicio')],
                      serviceDid && [t('Caducidad'), serviceDid.expiresAt === 0 ? t('No caduca') : formatUtc(new Date(serviceDid.expiresAt * 1000).toISOString())],
                      [t('Estado'), checkStatus('service-did', t('Activo'))],
                  ]),
              ])
    )
    $('key-view').replaceChildren(
        settingRows([
            [t('Cuenta'), copyable(key.address, t('cuenta del servicio')), t('Paga las comisiones de cada registro')],
            [t('Clave pública'), copyable(key.publicKey, t('clave pública'), shortHash(key.publicKey, 14, 8))],
            !role && [t('Vinculación'), checkStatus('key-binding', t('Es la clave actual del Service DID'))],
            [t('Creada'), formatUtc(key.createdAt), t('Cifrada en local-secrets. Nunca se reemplaza: inclúyela en tus copias de seguridad')],
        ])
    )
}

// ---------- balance and funding ----------

function documentsLeft() {
    const balance = Number(status.key.balance)
    const cost = Number(status.costPerDocument)
    if (!Number.isFinite(balance) || !Number.isFinite(cost) || cost <= 0) return null
    return Math.floor(balance / cost)
}

function renderBalance() {
    const balanceCheck = checkOf('balance')
    const left = documentsLeft()
    const low = balanceCheck.state === 'missing' || (left !== null && left < 20)
    const tone = status.key.balance === null ? 'neutral' : balanceCheck.state === 'missing' || low ? 'warning' : 'success'
    $('balance-view').replaceChildren(
        element('div', { className: 'balance-main' }, [
            element('span', { className: 'balance-label', text: t('Saldo del servicio') }),
            element('div', { className: 'balance-amount' }, [element('span', { className: 'balance-number', text: status.key.balance ?? '—' }), element('span', { className: 'balance-unit', text: 'tokens' })]),
            element('span', { className: 'balance-meta' }, [
                statusLine(tone, left === null ? (status.key.balance === null ? t('Sin conexión con la red') : t('Coste por documento desconocido')) : t('Alcanza para unos {n} documentos', { n: left.toLocaleString(locale) })),
            ]),
        ]),
        element('div', { className: 'balance-side' }, [
            status.costPerDocument && element('div', { className: 'balance-stat' }, [element('span', { className: 'hint', text: t('Coste por documento') }), element('span', { text: `≈ ${status.costPerDocument}` })]),
            element('div', { className: 'balance-stat' }, [element('span', { className: 'hint', text: t('Cuenta') }), copyable(status.key.address, t('cuenta del servicio'), shortHash(status.key.address, 8, 6))]),
            fundingInFlight()
                ? element('span', { className: 'pill pill-warning' }, [element('span', { className: 'status-dot status-warning is-pulsing' }), document.createTextNode(t('Transferencia en camino'))])
                : status.funding
                  ? null
                  : button(fundingOpen ? t('Cerrar') : t('Añadir saldo'), () => {
                        fundingOpen = !fundingOpen
                        renderBalance()
                        renderFunding()
                        if (fundingOpen) $('funding-panel').querySelector('input[type="radio"]:checked')?.focus()
                    }, { glyph: fundingOpen ? null : 'wallet', primary: !fundingOpen }),
        ])
    )
}

function fundingInFlight() {
    return Boolean(status.funding?.transactionHash) && !status.funding.failure
}

function renderFunding() {
    clearTimeout(fundingTimer)
    const panel = $('funding-panel')
    const funding = status.funding
    if (fundingInFlight()) {
        panel.hidden = false
        panel.replaceChildren(
            element('div', { className: 'panel-header' }, [element('h3', { text: t('Transferencia enviada') })]),
            element('div', { className: 'panel-body' }, [
                element('p', { text: t('{amount} tokens desde {from}. El saldo se actualiza solo en cuanto la red la confirme.', { amount: funding.amount, from: shortHash(funding.unsignedTransaction.from, 8, 6) }) }),
                details([[t('Transacción'), copyable(funding.transactionHash, t('transacción'))]]),
            ])
        )
        fundingTimer = setTimeout(() => act(null, $('funding-error'), () => loadStatus()), POLL_MS)
        return
    }
    if (!fundingOpen && !funding) {
        panel.hidden = true
        return
    }
    panel.hidden = false
    if (funding) return panel.replaceChildren(element('div', { className: 'panel-header' }, [element('h3', { text: t('Añadir {amount} tokens', { amount: funding.amount }) })]), element('div', { className: 'panel-body' }, renderPreparedFunding(funding)))
    const transfer = () => {
        const form = element('form', { className: 'funding-form stacked-form' }, [
            element('label', { text: t('Cuenta que envía'), attributes: { for: 'funding-from' } }),
            element('input', { attributes: { id: 'funding-from', type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder: '0x…', value: status.organisation?.controllerAddress ?? '' } }),
            element('label', { text: t('Cantidad (tokens)'), attributes: { for: 'funding-amount' } }),
            element('div', { className: 'amount-row' }, [
                element('input', { attributes: { id: 'funding-amount', type: 'text', inputmode: 'decimal', autocomplete: 'off', value: suggestedAmount() } }),
                element('span', { className: 'hint', attributes: { id: 'funding-estimate' } }),
            ]),
            element('div', { className: 'actions' }, [element('button', { className: 'button', text: t('Preparar transferencia'), attributes: { type: 'submit' } })]),
        ])
        const estimate = () => {
            const cost = Number(status.costPerDocument)
            const amount = Number(form.querySelector('#funding-amount').value.replace(',', '.'))
            form.querySelector('#funding-estimate').textContent = cost > 0 && amount > 0 ? t('≈ {n} documentos', { n: Math.floor(amount / cost).toLocaleString(locale) }) : ''
        }
        form.addEventListener('input', estimate)
        form.addEventListener('submit', (event) => {
            event.preventDefault()
            act(form.querySelector('button[type="submit"]'), $('funding-error'), async () =>
                render(await call('POST', '/setup/api/funding', { json: { from: $('funding-from').value.trim(), amount: $('funding-amount').value.trim().replace(',', '.') } }))
            )
        })
        estimate()
        return form
    }
    panel.replaceChildren(
        element('div', { className: 'panel-header' }, [element('h3', { text: t('Añadir saldo') })]),
        element('div', { className: 'panel-body' }, [
            ...fundingChooser(status, {
                name: 'settings-funding-method',
                selected: fundingMethod,
                onSelect: (method) => {
                    fundingMethod = method
                    renderFunding()
                },
                transfer,
                recheck: (node) => act(node, $('funding-error'), () => loadStatus({ recheck: true })),
            }),
        ])
    )
}

/** Enough for about 100 documents, rounded up to a readable amount. */
function suggestedAmount() {
    const cost = Number(status.costPerDocument)
    if (!(cost > 0)) return '0.01'
    const target = cost * 100
    const magnitude = 10 ** Math.floor(Math.log10(target))
    return String(Math.ceil(target / magnitude) * magnitude)
}

function renderPreparedFunding(prepared) {
    const transaction = prepared.unsignedTransaction
    const errorTarget = $('funding-error')
    if (prepared.failure) {
        return [callout('danger', t('No se completó: {reason}.', { reason: prepared.failure })), element('div', { className: 'actions' }, [button(t('Preparar de nuevo'), (node) => act(node, errorTarget, async () => render(await call('DELETE', '/setup/api/funding'))))])]
    }
    const fileName = 'fund-stamp-tx.json'
    const textarea = element('textarea', { attributes: { id: 'funding-signed', rows: '3', spellcheck: 'false', placeholder: '0x…' } })
    return [
        element('ol', { className: 'steps' }, [
            element('li', {}, [
                element('strong', { text: t('Firma la transferencia. ') }),
                element('span', { className: 'muted', text: t('Con la cuenta {from}. Firmar no la envía.', { from: transaction.from }) }),
                ...signingOptions(transaction, fileName, [copyable(`did-gen sign-tx --keystore ./identity.keystore.json --tx-file ${fileName}`, t('comando de firma'))]),
            ]),
            element('li', {}, [
                element('label', { text: t('Pega la transacción firmada'), attributes: { for: 'funding-signed' } }),
                textarea,
                element('div', { className: 'actions' }, [
                    button(t('Enviar a la red'), (node) => act(node, errorTarget, async () => render(await call('POST', '/setup/api/funding/signed', { json: { signedTransaction: textarea.value.trim() } })))),
                    button(t('Cancelar'), (node) => act(node, errorTarget, async () => {
                        fundingOpen = false
                        render(await call('DELETE', '/setup/api/funding'))
                    }), { primary: false }),
                ]),
            ]),
        ]),
    ]
}

// ---------- permission ----------

function renderPermission() {
    const role = checkOf('role')
    const roleMode = status.mode === MODE.ROLE
    const parts = [
        settingRows([
            roleMode
                ? ['HASH_TIMESTAMP_ROLE', checkStatus('role', t('Concedido a la cuenta de Stamp')), t('Lo concede ISBE a la cuenta en este registro de evidencias; las evidencias se atribuyen a la cuenta, no a una entidad')]
                : [t('Autorización'), statusLine(STATE_TONE[checkOf('service-did').state], t('Service DID activo de la entidad')), t('No hace falta HASH_TIMESTAMP_ROLE: el Service DID activo autoriza el registro')],
            [t('Simulación de registro'), checkStatus('registry', t('El contrato acepta al servicio')), t('Se simula un registro sin enviarlo')],
        ]),
    ]
    if (roleMode && role.state === 'missing') {
        parts.push(
            element('div', { className: 'panel-body' }, [
                element('p', { className: 'hint', text: t('Sin este permiso se puede verificar, pero no registrar. Envía esta solicitud al equipo de ISBE:') }),
                element('div', { className: 'request-box' }, [element('pre', { className: 'document', text: roleRequest(status) }), copyable(roleRequest(status), t('solicitud de permiso'), t('Copiar solicitud'))]),
            ])
        )
    }
    $('permission-view').replaceChildren(...parts)
}

function renderEnvironment() {
    $('environment-view').replaceChildren(
        settingRows([
            [t('Red'), status.access.chainId ? t('Chain id {chainId}', { chainId: status.access.chainId }) : '—'],
            [t('Configuración completada'), status.completedAt ? formatUtc(status.completedAt) : t('Todavía no')],
            [t('Secretos'), element('code', { text: 'local-secrets/' }), t('Clave cifrada, contraseña y token de operador')],
            [t('Datos'), element('code', { text: '/data' }), t('Registro local (SQLite), PDFs y configuración')],
            [t('PRE y PRO'), t('Una instancia por entorno'), t('Cada una con su archivo de entorno, volumen, secretos y puertos (docs/pre-pro.md)')],
        ])
    )
}

// ---------- stamp ----------

function selectedPosition() {
    return document.querySelector('input[name="stamp-position"]:checked')?.value ?? stamp.position
}

function renderStamp() {
    $('certifying-text').replaceChildren(...stamp.certifyingText.map((line) => element('span', { text: line })))
    $('verification-details').replaceChildren(
        element('p', { className: 'hint' }, [document.createTextNode(t('El QR lleva a ')), element('code', { text: `${stamp.verificationBaseUrl.replace(/\/+$/, '')}/<${t('huella')}>` })]),
        element('p', { className: 'hint', text: t('Posición actual: {position} ({source})', { position: POSITIONS.find(([value]) => value === stamp.position)?.[1] ?? stamp.position, source: SOURCE[stamp.positionSource] }) })
    )
    const picker = $('position-picker')
    const legend = picker.querySelector('legend')
    picker.replaceChildren(
        legend,
        ...POSITIONS.map(([value, label]) =>
            element('label', { className: `position-option position-${value}` }, [
                element('input', { attributes: { type: 'radio', name: 'stamp-position', value, ...(value === stamp.position ? { checked: '' } : {}), ...(stamp.locked.position ? { disabled: '' } : {}) } }),
                element('span', { className: 'position-glyph', attributes: { 'aria-hidden': 'true' } }),
                element('span', { text: label }),
            ])
        )
    )
    $('position-locked').hidden = !stamp.locked.position
    $('save-position').hidden = stamp.locked.position
    $('logo-locked').hidden = !stamp.locked.logo
    $('logo-controls').hidden = stamp.locked.logo
    $('remove-logo').hidden = stamp.logo === null
}

async function loadLogo() {
    if (logoUrl) URL.revokeObjectURL(logoUrl)
    logoUrl = null
    if (stamp.logo === null) {
        $('logo-current').replaceChildren(element('p', { className: 'hint', text: t('Sin logotipo: el sello lleva el código QR y el texto.') }))
        return
    }
    const response = await request('GET', '/operator/settings/stamp/logo')
    if (!response.ok) throw new Error(t('No se pudo cargar el logotipo'))
    logoUrl = URL.createObjectURL(await response.blob())
    $('logo-current').replaceChildren(
        element('div', { className: 'logo-row' }, [
            element('img', { className: 'logo-preview', attributes: { src: logoUrl, alt: t('Logotipo actual del sello') } }),
            element('span', { className: 'hint', text: `${stamp.logo.format.toUpperCase()}, ${stamp.logo.width}×${stamp.logo.height} px (${SOURCE[stamp.logo.source]})` }),
        ])
    )
}

async function showPreview() {
    const response = await request('GET', `/operator/settings/stamp/preview?position=${encodeURIComponent(selectedPosition())}`)
    if (!response.ok) throw new Error(t('No se pudo generar la vista previa'))
    if (previewUrl) URL.revokeObjectURL(previewUrl)
    previewUrl = URL.createObjectURL(new Blob([await response.arrayBuffer()], { type: 'application/pdf' }))
    $('preview-frame').src = previewUrl
    $('preview-area').hidden = false
}

// ---------- publication ----------

async function loadPublications() {
    const [{ items, publicBaseUrl }, reach] = await Promise.all([call('GET', '/operator/publications'), call('GET', '/operator/publication-reach').catch(() => null)])
    const parts = []
    if (!publicBaseUrl && items.length > 0) parts.push(callout('warning', t('Falta la dirección pública: los enlaces de descarga son relativos al endpoint público.')))
    // Publishing only marks the file here: verifiers reach it through the URL the Service DID declares.
    else if (items.some((item) => !item.issuerAccount) && reach?.state === 'no-service-did' && reach.mode !== 'role') parts.push(callout('warning', t('Sin Service DID, quien verifica no puede encontrar la dirección pública de este servicio: los archivos publicados no le son accesibles.')))
    if (items.some((item) => item.issuerAccount)) parts.push(callout('info', t('Los archivos registrados con una cuenta autorizada (ROLE) solo se descargan con su enlace directo: sin Service DID, el verificador de ISBE no puede encontrar este servicio ni ofrecerlos.')))
    if (items.some((item) => !item.issuerAccount) && reach?.state === 'not-declared') parts.push(callout('warning', t('El Service DID todavía no declara la URL pública: quien verifica no puede descargar estos archivos hasta que la declares (abajo).')))
    if (items.length === 0) {
        parts.push(element('div', { className: 'inline-empty' }, [icon('file'), element('span', { text: t('Ningún documento publicado: todos son privados.') })]))
        return $('publication-content').replaceChildren(...parts)
    }
    const rows = items.flatMap((item) =>
        [item.original, item.stamped]
            .filter((registration) => registration?.publishedAt)
            .map((registration) => {
                const link = item.publicLinks.find((candidate) => candidate.hash === registration.hash)
                return element('tr', {}, [
                    element('td', {}, [
                        element('div', { className: 'file-name', text: item.fileName }),
                        element('div', { className: 'hint', text: registration.kind === 'original' ? t('PDF original') : t('PDF sellado') }),
                        item.issuerAccount ? badge([t('Solo con enlace directo'), 'warning']) : null,
                    ]),
                    element('td', { className: 'small', text: formatUtc(registration.publishedAt) }),
                    element('td', {}, [link ? copyable(link.url, t('enlace público'), link.url.length > 48 ? `${link.url.slice(0, 30)}…${link.url.slice(-14)}` : link.url) : null]),
                    element('td', { className: 'col-actions' }, [
                        button(t('Despublicar'), (node) => act(node, $('publication-error'), async () => {
                            await call('PUT', `/operator/evidence/${registration.hash}/publication`, { json: { published: false } })
                            await loadPublications()
                        }), { primary: false, small: true }),
                    ]),
                ])
            })
    )
    parts.push(
        element('div', { className: 'table-wrapper' }, [
            element('table', {}, [
                element('thead', {}, [element('tr', {}, [t('Documento'), t('Publicado'), t('Enlace público'), ''].map((title) => element('th', { text: title, attributes: { scope: 'col' } })))]),
                element('tbody', {}, rows),
            ]),
        ])
    )
    $('publication-content').replaceChildren(...parts)
}

// ---------- public address: saved, reachable, declared in the Service DID ----------

/** Matches the server rule: plain http is only accepted for a loopback host, to try the flow locally. */
function isLoopback(url) {
    try {
        const { hostname } = new URL(url)
        return ['localhost', '127.0.0.1', '[::1]'].includes(hostname) || hostname.endsWith('.localhost')
    } catch {
        return false
    }
}

async function loadPublicEndpoint() {
    publicEndpoint = await call('GET', '/operator/settings/public-endpoint')
    const input = $('public-url')
    if (document.activeElement !== input) input.value = publicEndpoint.url ?? ''
    input.disabled = publicEndpoint.locked
    $('save-public-url').hidden = publicEndpoint.locked
    $('public-url-locked').hidden = !publicEndpoint.locked
    renderPublicAddress()
}

async function loadIdentity() {
    clearTimeout(identityTimer)
    try {
        identity = await call('GET', '/setup/api/service-document')
        identityFailed = false
    } catch (error) {
        identity = null
        identityFailed = true
        renderPublicAddress()
        $('identity-content').replaceChildren(element('p', { className: 'muted', text: t('No se pudo consultar el Service DID en la red.') }))
        throw error
    }
    renderPublicAddress()
}

function isInFlight(transaction) {
    return Boolean(transaction?.transactionHash) && !transaction.failure
}

function prettyJson(raw) {
    if (!raw) return t('(vacío)')
    try {
        return JSON.stringify(JSON.parse(raw), null, 2)
    } catch {
        return raw
    }
}

/** One row of the public address status: tone is a status-dot tone, extra is an optional node. */
function stepItem(title, tone, detail, extra = null) {
    return element('li', { className: `check-item${tone === 'neutral' ? ' check-blocked' : ''}` }, [
        element('span', { className: `status-dot status-${tone}`, attributes: { 'aria-hidden': 'true' } }),
        element('div', {}, [element('span', { className: 'check-title', text: title }), detail && element('span', { className: 'check-detail', text: detail }), extra]),
    ])
}

function savedStep(url) {
    if (!url) return stepItem(t('Guardada'), 'warning', t('Escribe la dirección y guárdala.'))
    if (isLoopback(url)) return stepItem(t('Guardada'), 'warning', t('{url}: dirección local, solo sirve para probar en esta máquina.', { url }))
    return stepItem(t('Guardada'), 'success', url)
}

function reachableStep(url) {
    const title = t('Accesible')
    if (!url) return stepItem(title, 'neutral', t('Falta la dirección.'))
    const check = button(t('Comprobar'), (node) =>
        act(node, $('public-url-error'), async () => {
            endpointCheck = await call('POST', '/operator/settings/public-endpoint/check')
            renderPublicAddress()
        }), { primary: false, small: true })
    if (!endpointCheck) return stepItem(title, 'neutral', t('Sin comprobar.'), element('div', { className: 'actions' }, [check]))
    const tone = endpointCheck.state !== 'ok' ? 'danger' : isLoopback(url) ? 'warning' : 'success'
    const note = isLoopback(url) ? t('Responde en esta máquina, pero desde fuera no se llega a una dirección local.') : t('Comprobado desde el propio servicio: compruébalo también desde fuera de tu red.')
    return stepItem(title, tone, endpointCheck.detail, element('div', {}, [element('span', { className: 'check-detail', text: note }), element('div', { className: 'actions' }, [check])]))
}

function declaredStep(url) {
    const title = t('Declarada en el Service DID')
    if (identityFailed) return stepItem(title, 'danger', t('No se pudo consultar la red.'))
    if (!identity) return stepItem(title, 'neutral', t('Consultando la red…'))
    if (status?.mode === MODE.ROLE) return stepItem(title, 'neutral', t('No aplica con una cuenta autorizada (ROLE): no hay Service DID en el que declararla.'))
    if (!identity.serviceDid) return stepItem(title, 'neutral', t('El servicio todavía no tiene un Service DID activo: complétalo en el asistente de configuración.'))
    if (identity.problem) return stepItem(title, 'danger', identity.problem)
    if (isInFlight(identity.update)) return stepItem(title, 'info', t('Actualización enviada: esperando a que la red la confirme.'))
    if (identity.published && isLoopback(url)) return stepItem(title, 'warning', t('Declara {url}, una dirección local: los verificadores de fuera no pueden llegar. Guarda la dirección pública real y vuelve a declararla.', { url }))
    if (identity.published) return stepItem(title, 'success', t('Declara {url}: los verificadores encuentran este servicio.', { url }))
    if (!url) return stepItem(title, 'neutral', identity.onChainEndpoint ? t('Declara {url}.', { url: identity.onChainEndpoint }) : t('Todavía no declara ninguna dirección.'))
    if (identity.update) return stepItem(title, 'warning', t('Pendiente: firma la actualización y envíala a la red.'))
    return stepItem(title, 'warning', identity.onChainEndpoint ? t('Declara otra dirección ({url}): hay que actualizarlo.', { url: identity.onChainEndpoint }) : t('Pendiente: todavía no declara esta dirección.'))
}

function renderPublicAddress() {
    const url = publicEndpoint?.url ?? null
    $('public-url-steps').replaceChildren(savedStep(url), reachableStep(url), declaredStep(url))
    $('declaration-content').replaceChildren(...declarationParts(url))
    // «Opciones avanzadas» shows the same on-chain document: keep it in step with every change.
    renderServiceDocument()
    clearTimeout(identityTimer)
    if (isInFlight(identity?.update)) identityTimer = setTimeout(() => act(null, $('public-url-error'), loadIdentity), POLL_MS)
}

/** The step that writes the address into the Service DID, when it is the one left to do. */
function declarationParts(url) {
    if (declarationSent && identity?.published) return [callout('success', t('Actualización confirmada: el Service DID ya declara {url}.', { url: identity.onChainEndpoint }))]
    if (!url || !identity?.serviceDid || identity.problem || identity.published) return []
    const update = identity.update
    if (isInFlight(update)) {
        return [
            callout('info', t('Transacción enviada. Esta página comprueba la red cada pocos segundos y se actualiza sola cuando la confirme.')),
            details([[t('Transacción'), copyable(update.transactionHash, t('transacción'))]]),
        ]
    }
    declarationSent = false
    if (update) return renderPreparedUpdate(update)
    return [
        element('details', { className: 'disclosure' }, [element('summary', { text: t('Documento que se guardará en la red') }), element('pre', { className: 'document', text: prettyJson(identity.proposedDocument) })]),
        renderUpdateForm(url),
    ]
}

function renderServiceDocument() {
    const target = $('identity-content')
    if (status?.mode === MODE.ROLE) return target.replaceChildren(element('p', { className: 'muted', text: t('No aplica: con una cuenta autorizada (ROLE) no hay Service DID.') }))
    if (!identity?.serviceDid) return target.replaceChildren(element('p', { className: 'muted', text: t('El servicio todavía no tiene un Service DID activo.') }))
    target.replaceChildren(
        details([[t('Dirección declarada'), identity.onChainEndpoint ? copyable(identity.onChainEndpoint, t('dirección declarada')) : t('Ninguna')]]),
        element('details', { className: 'disclosure' }, [element('summary', { text: t('Documento en la red') }), element('pre', { className: 'document', text: prettyJson(identity.onChainDocument) })])
    )
}

function renderUpdateForm(url) {
    const local = isLoopback(url)
    const form = element('form', { className: 'stacked-form' }, [
        element('h4', { text: t('Declarar la dirección en la red') }),
        element('label', { text: t('Cuenta controladora del DID'), attributes: { for: 'controller-address' } }),
        element('input', { attributes: { id: 'controller-address', type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder: '0x…', value: identity.controllerAddress ?? '' } }),
        element('p', { className: 'hint', text: t('La firma quien gestiona el DID de tu organización, con su clave.') }),
        local &&
            element('label', { className: 'checkbox' }, [
                element('input', { attributes: { id: 'confirm-local', type: 'checkbox' } }),
                element('span', { text: ` ${t('Entiendo que {url} es una dirección local y que la red es pública: solo quiero probar.', { url })}` }),
            ]),
        element('div', { className: 'actions' }, [element('button', { className: 'button', text: t('Preparar la actualización'), attributes: { type: 'submit' } })]),
    ])
    form.addEventListener('submit', (event) => {
        event.preventDefault()
        act(form.querySelector('button[type="submit"]'), $('public-url-error'), async () => {
            if (local && !$('confirm-local').checked) throw new Error(t('Confirma que quieres declarar una dirección local, o guarda antes la dirección pública real.'))
            identity = await call('POST', '/setup/api/service-document', { json: { controllerAddress: $('controller-address').value.trim() } })
            renderPublicAddress()
        })
    })
    return form
}

function renderPreparedUpdate(prepared) {
    const transaction = prepared.unsignedTransaction
    const fileName = 'update-service-document-tx.json'
    const errorTarget = $('public-url-error')
    if (prepared.failure) {
        const again = (node) =>
            act(node, errorTarget, async () => {
                await call('DELETE', '/setup/api/service-document')
                identity = await call('POST', '/setup/api/service-document', { json: { controllerAddress: transaction.from } })
                renderPublicAddress()
            })
        return [callout('danger', t('No se completó: {reason}. Hay que firmar una nueva.', { reason: prepared.failure })), button(t('Preparar de nuevo'), again)]
    }
    const textarea = element('textarea', { attributes: { id: 'service-document-signed', rows: '3', spellcheck: 'false', placeholder: '0x…' } })
    return [
        element('ol', { className: 'steps' }, [
            element('li', {}, [
                element('strong', { text: t('Firma la actualización. ') }),
                element('span', { className: 'muted', text: t('Con la cuenta {from}.', { from: transaction.from }) }),
                ...signingOptions(transaction, fileName, [copyable(`did-gen sign-tx --keystore ./identity.keystore.json --tx-file ${fileName}`, t('comando de firma'))]),
            ]),
            element('li', {}, [
                element('label', { text: t('Pega la transacción firmada'), attributes: { for: 'service-document-signed' } }),
                textarea,
                element('div', { className: 'actions' }, [
                    button(t('Enviar a la red'), (node) => act(node, errorTarget, async () => {
                        identity = await call('POST', '/setup/api/service-document/signed', { json: { signedTransaction: textarea.value.trim() } })
                        declarationSent = true
                        renderPublicAddress()
                    })),
                    button(t('Descartar'), (node) => act(node, errorTarget, async () => {
                        identity = await call('DELETE', '/setup/api/service-document')
                        renderPublicAddress()
                    }), { primary: false }),
                ]),
            ]),
        ]),
    ]
}

// ---------- wiring ----------

function wire() {
    $('edit-access').addEventListener('click', () => {
        editingAccess = true
        renderAccess()
        $('rpc-url').disabled ? $('contract-address').focus() : $('rpc-url').focus()
    })
    $('cancel-access').addEventListener('click', () => {
        editingAccess = false
        $('rpc-url').value = ''
        showMessage($('access-error'), '')
        renderAccess()
    })
    $('access-form').addEventListener('submit', (event) => {
        event.preventDefault()
        const body = { contractAddress: $('contract-address').value.trim(), chainId: $('chain-id').value.trim() }
        const rpcUrl = $('rpc-url').value.trim()
        // Left empty: keep the saved URL, which the page never receives in full.
        if (rpcUrl !== '' || !status?.access.rpcUrl) body.rpcUrl = rpcUrl
        act(event.submitter, $('access-error'), async () => {
            const next = await call('PUT', '/setup/api/access', { json: body })
            editingAccess = false
            $('rpc-url').value = ''
            render(next)
            await refreshConnection()
        })
    })

    $('save-position').addEventListener('click', (event) =>
        act(event.currentTarget, $('stamp-error'), async () => {
            stamp = { ...stamp, ...(await call('PUT', '/operator/settings/stamp', { json: { position: selectedPosition() } })) }
            renderStamp()
            showMessage($('position-status'), t('Guardada: se aplica al siguiente documento.'))
            setTimeout(() => showMessage($('position-status'), ''), 4000)
        })
    )
    $('preview').addEventListener('click', (event) => act(event.currentTarget, $('stamp-error'), showPreview))
    $('logo-file').addEventListener('change', (event) => {
        const file = event.currentTarget.files?.[0]
        event.currentTarget.value = ''
        if (!file) return
        act(null, $('stamp-error'), async () => {
            stamp = { ...stamp, ...(await call('PUT', '/operator/settings/stamp/logo', { body: file, type: file.type || 'application/octet-stream' })) }
            renderStamp()
            await loadLogo()
            if (!$('preview-area').hidden) await showPreview()
        })
    })
    $('remove-logo').addEventListener('click', (event) =>
        act(event.currentTarget, $('stamp-error'), async () => {
            stamp = { ...stamp, ...(await call('DELETE', '/operator/settings/stamp/logo')) }
            renderStamp()
            await loadLogo()
            if (!$('preview-area').hidden) await showPreview()
        })
    )
    $('refresh-publications').addEventListener('click', (event) => act(event.currentTarget, $('publication-error'), loadPublications))
    $('public-url-form').addEventListener('submit', (event) => {
        event.preventDefault()
        act(event.submitter, $('public-url-error'), async () => {
            await call('PUT', '/operator/settings/public-endpoint', { json: { url: $('public-url').value.trim() } })
            endpointCheck = null
            await Promise.all([loadPublicEndpoint(), loadIdentity(), loadPublications()])
        })
    })
    $('refresh-identity').addEventListener('click', (event) => act(event.currentTarget, $('public-url-error'), loadIdentity))
    window.addEventListener('hashchange', () => showSection({ focus: true }))

    startShell({
        active: 'settings',
        page: t('Configuración'),
        enter: async () => {
            showSection()
            renderConnector(true)
            stamp = await call('GET', '/operator/settings/stamp')
            renderStamp()
            await Promise.all([
                act(null, $('access-error'), () => loadStatus()),
                act(null, $('stamp-error'), loadLogo),
                act(null, $('public-url-error'), loadPublicEndpoint),
                act(null, $('publication-error'), loadPublications),
                act(null, $('public-url-error'), loadIdentity),
            ])
        },
        leave: () => {
            declarationSent = false
            clearTimeout(identityTimer)
            clearTimeout(fundingTimer)
        },
    })
}

wire()
