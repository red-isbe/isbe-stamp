// Setup assistant: five steps from `docker compose up` to the first registration. Progress
// lives in the data volume, so the assistant resumes where it was left. No framework, no
// inline scripts (strict CSP). Every value from the API is rendered with textContent.

import {
    $,
    CHECK_TITLE,
    act as run,
    badge,
    button,
    call,
    callout,
    copyable,
    details,
    element,
    formatUtc,
    icon,
    refreshConnection,
    shortHash,
    showMessage,
    signingOptions,
    startShell,
} from './shell.js'
import { t } from './i18n.js'
import { MODE, accountAuthorization, authorizationChecks, methodPicker } from './authorization.js'
import { fundingChooser } from './funding.js'

const POLL_MS = 5_000
/** Permission and faucet funds arrive from outside, with no transaction to follow. */
const SLOW_POLL_MS = 30_000

const ALL_STEPS = [
    { id: 'paso-1', title: t('Conexión ISBE'), checks: ['access', 'network', 'contract'] },
    { id: 'paso-2', title: t('Credenciales'), checks: ['key'] },
    { id: 'paso-3', title: t('Autorización'), checks: authorizationChecks(MODE.SERVICE_DID) },
    { id: 'paso-4', title: t('Saldo'), checks: ['balance'] },
    { id: 'paso-5', title: t('Listo'), checks: ['registry'] },
]

/**
 * Always five steps. Step 3 (Autorización) checks whatever the chosen method needs: an active
 * Service DID bound to the key (default), or HASH_TIMESTAMP_ROLE granted to the signing
 * account itself. Neither needs anything of the other.
 */
function steps() {
    const mode = status?.mode ?? MODE.SERVICE_DID
    return ALL_STEPS.map((step) => (step.id === 'paso-3' ? { ...step, checks: authorizationChecks(mode) } : step))
}

const STEP_BADGE = {
    done: [t('Completado'), 'success'],
    current: [t('Pendiente'), 'warning'],
    waiting: [t('Esperando a la red'), 'warning'],
    error: [t('Error'), 'danger'],
    blocked: [t('A la espera'), 'neutral'],
}

let status = null
let pollTimer = null
let shown = null
let editingAccess = false
/** Funding option chosen in step 4; null: the default for the method in use. */
let fundingMethod = null

// ---------- API ----------

function api(method, path, body) {
    return call(method, `/setup/api${path}`, body === undefined ? undefined : { json: body })
}

/** Runs an operation that answers the new status, showing its error in `target`. */
function act(node, target, operation) {
    return run(node, target, async () => render(await operation()))
}

function checkOf(id) {
    return status?.checks.find((check) => check.id === id) ?? { id, state: 'blocked', detail: '' }
}

function stepState(step) {
    if (step.id === 'paso-5') return status.ready ? 'done' : 'blocked'
    const states = step.checks.map((id) => checkOf(id).state)
    if (states.every((state) => state === 'ok')) return 'done'
    if (states.includes('error')) return 'error'
    if (states.includes('waiting')) return 'waiting'
    if (states.every((state) => state === 'blocked')) return 'blocked'
    return 'current'
}

// ---------- the assistant ----------

function render(next) {
    status = next
    clearTimeout(pollTimer)
    renderSteps()
    renderAccess()
    renderKey()
    renderAuthorization()
    renderReadiness()
    renderActivation()
    const waiting = status.checks.some((check) => check.state === 'waiting') || isInFlight(status.registration) || isInFlight(status.funding)
    const external = (status.mode === MODE.ROLE ? ['role', 'balance'] : ['balance']).some((id) => checkOf(id).state === 'missing')
    if (waiting) pollTimer = setTimeout(refresh, POLL_MS)
    else if (external) pollTimer = setTimeout(refreshUnlessEditing, SLOW_POLL_MS)
    refreshConnection().catch(() => {})
}

async function refresh() {
    await act(null, $('global-error'), () => api('GET', '/status'))
}

/** A render replaces the forms: wait while someone is typing or has pasted a signature. */
function refreshUnlessEditing() {
    const editing = document.activeElement?.matches('input, textarea') || [...document.querySelectorAll('textarea')].some((area) => area.value.trim() !== '')
    if (editing) pollTimer = setTimeout(refreshUnlessEditing, SLOW_POLL_MS)
    else refresh()
}

function isInFlight(transaction) {
    return Boolean(transaction?.transactionHash) && !transaction.failure
}

function firstOpenStep() {
    return steps().find((step) => stepState(step) !== 'done')?.id ?? 'paso-5'
}

function show(id, { focus = false } = {}) {
    shown = id
    for (const step of ALL_STEPS) $(step.id).hidden = step.id !== id
    for (const link of document.querySelectorAll('[data-step]')) {
        const active = link.dataset.step === id
        link.classList.toggle('is-active', active)
        if (active) link.setAttribute('aria-current', 'step')
        else link.removeAttribute('aria-current')
    }
    if (focus) $(id).querySelector('h2')?.focus()
}

function renderSteps() {
    $('steps').replaceChildren(
        ...steps().map((step, index) => {
            const state = stepState(step)
            const link = element('a', { className: `wizard-link state-${state}`, attributes: { href: `#${step.id}`, 'data-step': step.id } }, [
                element('span', { className: 'wizard-number', attributes: { 'aria-hidden': 'true' } }, [state === 'done' ? icon('check', { size: 14 }) : document.createTextNode(String(index + 1))]),
                element('span', { className: 'wizard-text' }, [element('span', { text: step.title }), element('span', { className: 'muted small', text: STEP_BADGE[state][0] })]),
            ])
            return element('li', {}, [link])
        })
    )
    // Footer of each step: continue to the next one once this one is done.
    const visible = steps()
    visible.forEach((step, index) => {
        const kicker = $(step.id).querySelector('.step-kicker')
        if (kicker) kicker.textContent = t('Paso {n} de {total}', { n: index + 1, total: visible.length })
    })
    for (const footer of document.querySelectorAll('.step-footer')) {
        const index = visible.findIndex((candidate) => candidate.id === footer.closest('.wizard-step').id)
        const step = visible[index]
        if (step === undefined) continue
        footer.dataset.next = visible[index + 1]?.id ?? footer.dataset.next
        const done = stepState(step) === 'done'
        footer.replaceChildren(
            done
                ? element('a', { className: 'button button-arrow', attributes: { href: `#${footer.dataset.next}` }, text: t('Continuar') })
                : element('p', { className: 'muted small', text: t('Completa este paso para continuar.') })
        )
    }
    const fromHash = location.hash.slice(1)
    const shownVisible = visible.some((step) => step.id === shown) ? shown : null
    show(visible.some((step) => step.id === fromHash) ? fromHash : shownVisible ?? firstOpenStep())
}

function renderAccess() {
    const { access } = status
    const editable = !access.locked.rpcUrl
    const showForm = editingAccess || !access.rpcUrl || !access.contractAddress
    $('access-form').hidden = !showForm
    $('cancel-access').hidden = !editingAccess
    const summary = [
        element('ul', { className: 'check-list' }, ['access', 'network', 'contract'].map((id) => {
            const check = checkOf(id)
            return element('li', { className: `check-item check-${check.state}` }, [
                element('span', { className: `status-dot status-${{ ok: 'success', missing: 'warning', waiting: 'warning', error: 'danger', blocked: 'neutral' }[check.state]}`, attributes: { 'aria-hidden': 'true' } }),
                element('div', {}, [element('span', { className: 'check-title', text: CHECK_TITLE[id] }), check.detail && element('span', { className: 'check-detail muted small', text: check.detail })]),
            ])
        })),
    ]
    if (!showForm) {
        summary.unshift(
            details([
                [t('URL de acceso RPC'), element('span', {}, [element('code', { text: access.rpcUrl }), element('span', { className: 'muted small', text: ` · ${t('oculta por seguridad')}` })])],
                [t('Red'), access.network ?? (access.chainId ? t('Chain id {chainId}', { chainId: access.chainId }) : '—')],
                [t('Registro de evidencias'), copyable(access.contractAddress, t('dirección del registro de evidencias'))],
            ])
        )
        if (editable) summary.push(element('div', { className: 'actions' }, [button(t('Editar'), () => {
            editingAccess = true
            renderAccess()
            $('rpc-url').focus()
        }, { primary: false, small: true, glyph: 'edit' })]))
    }
    $('access-summary').replaceChildren(...(access.rpcUrl || access.contractAddress ? summary : []))
    const rpc = $('rpc-url')
    rpc.disabled = access.locked.rpcUrl
    rpc.placeholder = access.rpcUrl ? t('Guardada: {url} (escríbela solo para cambiarla)', { url: access.rpcUrl }) : 'https://…'
    $('access-locked').hidden = !access.locked.rpcUrl
}

function renderKey() {
    const { key } = status
    $('key-details').replaceChildren(
        details([
            [t('Cuenta'), copyable(key.address, t('cuenta del servicio'))],
            [t('Clave pública'), copyable(key.publicKey, t('clave pública'), shortHash(key.publicKey, 18, 8))],
            [t('Saldo'), key.balance === null ? '—' : t('{amount} tokens', { amount: key.balance })],
            [t('Creada'), formatUtc(key.createdAt)],
        ]),
        callout('info', t('Esta es la cuenta que firma cada registro y paga sus comisiones. En el paso siguiente eliges cómo se autoriza: mediante un Service DID de tu entidad o con el permiso de registro concedido a esta misma cuenta (ROLE).'))
    )
}

/** Step 3: the method picker, then only what the chosen method needs. */
function renderAuthorization() {
    const role = status.mode === MODE.ROLE
    $('method-picker').replaceChildren(
        methodPicker(status, {
            apply: (mode) => act(null, $('service-error'), () => api('PUT', '/mode', { mode })),
        })
    )
    $('service-panel').hidden = role
    $('account-panel').hidden = !role
    if (role) {
        $('service-content').replaceChildren()
        $('account-content').replaceChildren(...accountAuthorization(status, { recheck: (node) => act(node, $('service-error'), () => api('GET', '/status')) }))
    } else {
        $('account-content').replaceChildren()
        renderServiceDid()
    }
}

function renderServiceDid() {
    const target = $('service-content')
    if (checkOf('access').state !== 'ok' || checkOf('contract').state !== 'ok') return target.replaceChildren(element('p', { className: 'muted', text: t('Completa primero la conexión con ISBE.') }))

    if (status.serviceDid) {
        const service = status.serviceDid
        const binding = checkOf('key-binding')
        const entity = checkOf('entity')
        return target.replaceChildren(
            checkOf('service-did').state === 'ok' && binding.state === 'ok' && entity.state === 'ok'
                ? callout('success', t('El servicio está autorizado: su Service DID está activo y firma con su clave.'))
                : callout('danger', [checkOf('service-did'), binding, entity].find((check) => check.state !== 'ok' && check.state !== 'blocked')?.detail ?? t('El Service DID no es válido.')),
            details([
                [t('Service DID'), copyable(service.text ?? service.bytes32, t('Service DID'))],
                [t('Entidad'), copyable(service.entityDid, t('DID de la entidad'))],
                [t('Caduca'), service.expiresAt === 0 ? t('Nunca') : formatUtc(new Date(service.expiresAt * 1000).toISOString())],
            ])
        )
    }
    if (status.candidates.length > 0) return target.replaceChildren(...renderCandidates())

    const registration = status.registration
    if (registration && isInFlight(registration)) {
        return target.replaceChildren(
            callout('info', t('Registro enviado. Esperando a que la red lo confirme; esta página se actualiza sola.')),
            details([[t('Transacción'), copyable(registration.transactionHash, t('transacción'))]])
        )
    }
    if (registration) return target.replaceChildren(...renderPrepared(registration, 'register-service-did-tx.json', 'registration', $('service-error')))
    return target.replaceChildren(renderRegistrationForm())
}

function renderCandidates() {
    const options = status.candidates.map((candidate, index) =>
        element('label', { className: 'choice' }, [
            element('input', { attributes: { type: 'radio', name: 'service-did', value: candidate.bytes32, ...(index === 0 ? { checked: '' } : {}) } }),
            element('span', { text: ` ${candidate.text ?? candidate.bytes32} · ${candidate.entityDid}` }),
        ])
    )
    return [
        callout('warning', t('La clave del servicio tiene varios Service DIDs activos. Elige con cuál firma; se recordará.')),
        ...options,
        element('div', { className: 'actions' }, [
            button(t('Usar este Service DID'), (node) => {
                const chosen = document.querySelector('input[name="service-did"]:checked')?.value
                return act(node, $('service-error'), () => api('PUT', '/service-did', { serviceDid: chosen }))
            }),
        ]),
    ]
}

function field(id, label, attributes = {}, hint = null) {
    return [
        element('label', { text: label, attributes: { for: id } }),
        element('input', { attributes: { id, type: 'text', autocomplete: 'off', spellcheck: 'false', ...attributes } }),
        hint && element('p', { className: 'muted small', text: hint }),
    ]
}

function renderRegistrationForm() {
    const organisation = status.organisation
    const form = element('form', { className: 'stacked-form' }, [
        element('p', { text: t('Pide estos datos a quien gestiona el DID de tu organización. El servicio prepara la operación; esa persona la revisa y la firma con su clave, y tú pegas aquí el resultado.') }),
        ...field('entity-did', t('DID de la entidad'), { placeholder: 'did:isbe:uc:z…', value: organisation?.entityDid ?? '' }),
        ...field('controller-address', t('Cuenta controladora del DID'), { placeholder: '0x…', value: organisation?.controllerAddress ?? '' }, t('La dirección de la clave de tu organización que firmará (did-gen la muestra como «eoa»). Paga una pequeña comisión.')),
        ...field('label', t('Etiqueta'), { value: 'isbe-stamp' }),
        ...field('validity-days', t('Validez en días'), { value: '365', inputmode: 'numeric' }, t('Se puede ampliar antes de que caduque. 0 = no caduca.')),
        element('div', { className: 'actions' }, [element('button', { className: 'button', text: t('Preparar la autorización'), attributes: { type: 'submit' } })]),
    ])
    form.addEventListener('submit', (event) => {
        event.preventDefault()
        act(form.querySelector('button[type="submit"]'), $('service-error'), () =>
            api('POST', '/registration', {
                entityDid: $('entity-did').value.trim(),
                controllerAddress: $('controller-address').value.trim(),
                label: $('label').value.trim(),
                validityDays: Number($('validity-days').value.trim()),
            })
        )
    })
    return form
}

/**
 * A transaction prepared for the organisation: what to sign, how, and where to paste the
 * result. `kind` is the API path: registration or funding.
 */
function renderPrepared(prepared, fileName, kind, errorTarget) {
    const transaction = prepared.unsignedTransaction
    if (prepared.failure) {
        return [callout('danger', t('No se completó: {failure}.', { failure: prepared.failure })), button(t('Preparar de nuevo'), (node) => act(node, errorTarget, () => api('DELETE', `/${kind}`)))]
    }
    const command = `did-gen sign-tx --keystore ./identity.keystore.json --tx-file ${fileName}`
    const inline = `did-gen sign-tx --keystore ./identity.keystore.json --tx '${JSON.stringify(transaction)}'`
    const textarea = element('textarea', { attributes: { id: `${kind}-signed`, rows: '4', spellcheck: 'false', placeholder: '0x…' } })
    return [
        element('ol', { className: 'steps' }, [
            element('li', {}, [
                element('strong', { text: `${t('Quien gestiona el DID de la organización la revisa y la firma con su clave.')} ` }),
                element('span', { text: t('Debe firmarla la cuenta {from}. Firmarla no la envía: lo hace este asistente.', { from: transaction.from }) }),
                ...signingOptions(transaction, fileName, [
                    copyable(command, t('comando de firma')),
                    element('p', { className: 'muted small' }, [document.createTextNode(`${t('O, en Linux o Mac, sin descargar el archivo:')} `), copyable(inline, t('comando de firma en una línea'), t('comando en una línea'))]),
                    element('p', { className: 'muted small', text: t('did-gen pide la contraseña de su keystore y muestra la transacción firmada (0x…).') }),
                ]),
            ]),
            element('li', {}, [
                element('label', { text: t('Pega aquí la transacción firmada'), attributes: { for: `${kind}-signed` } }),
                textarea,
                element('div', { className: 'actions' }, [
                    button(t('Enviar a la red'), (node) => act(node, errorTarget, () => api('POST', `/${kind}/signed`, { signedTransaction: textarea.value.trim() }))),
                    button(t('Descartar'), (node) => act(node, errorTarget, () => api('DELETE', `/${kind}`)), { primary: false }),
                ]),
            ]),
        ]),
        element('p', { className: 'muted small', text: t('Preparada {date}. Antes de enviarla se comprueba que la firma es de {from} y que nada ha cambiado.', { date: formatUtc(prepared.preparedAt), from: transaction.from }) }),
    ]
}

function renderReadiness() {
    const balance = checkOf('balance')
    const parts = [
        element('p', { className: 'hint', text: t('Más adelante puedes consultarlo y añadir saldo cuando quieras en Configuración › Saldo y permisos.') }),
    ]
    if (balance.state === 'blocked') {
        parts.push(element('p', { className: 'muted', text: t('Se comprueba cuando el servicio esté autorizado (paso 3).') }))
        return $('funding-content').replaceChildren(...parts)
    }
    parts.push(
        callout(balance.state === 'ok' ? 'success' : 'warning', balance.detail),
        details([
            [t('Cuenta del servicio'), copyable(status.key.address, t('cuenta del servicio'))],
            status.costPerDocument && [t('Coste por documento'), t('≈ {amount} tokens (original y copia sellada)', { amount: status.costPerDocument })],
        ])
    )
    const funding = status.funding
    if (funding && isInFlight(funding)) {
        parts.push(callout('info', t('Transferencia de {amount} tokens enviada; esperando la confirmación.', { amount: funding.amount })))
    } else if (funding) {
        parts.push(element('p', { text: t('Transferencia de {amount} tokens desde {from}:', { amount: funding.amount, from: funding.unsignedTransaction.from }) }), ...renderPrepared(funding, 'fund-stamp-tx.json', 'funding', $('funding-error')))
    } else if (balance.state !== 'ok') {
        parts.push(
            ...fundingChooser(status, {
                selected: fundingMethod,
                onSelect: (method) => {
                    fundingMethod = method
                    renderReadiness()
                },
                transfer: renderFundingForm,
                recheck: (node) => act(node, $('funding-error'), () => api('GET', '/status')),
            })
        )
    }
    $('funding-content').replaceChildren(...parts)
}

function renderFundingForm() {
    const form = element('form', { className: 'stacked-form' }, [
        ...field('funding-from', t('Cuenta que envía el saldo'), { placeholder: '0x…', value: status.organisation?.controllerAddress ?? '' }),
        ...field('funding-amount', t('Cantidad (tokens)'), { value: '0.01', inputmode: 'decimal' }),
        element('div', { className: 'actions' }, [element('button', { className: 'button button-ghost', text: t('Preparar la transferencia'), attributes: { type: 'submit' } })]),
    ])
    form.addEventListener('submit', (event) => {
        event.preventDefault()
        act(form.querySelector('button[type="submit"]'), $('funding-error'), () => api('POST', '/funding', { from: $('funding-from').value.trim(), amount: $('funding-amount').value.trim() }))
    })
    return form
}

function renderActivation() {
    const target = $('activation-content')
    if (status.ready) {
        return target.replaceChildren(
            callout(
                'success',
                `${status.completedAt ? t('Todo comprobado ({date}).', { date: formatUtc(status.completedAt) }) : t('Todo comprobado.')} ${
                    status.mode === MODE.ROLE
                        ? t('El servicio registra documentos con la cuenta autorizada {account}.', { account: status.key.address })
                        : t('El servicio registra documentos en nombre de {entity}.', { entity: status.serviceDid?.entityDid ?? t('tu entidad') })
                }`
            ),
            element('p', { className: 'muted', text: t('A partir de ahora la aplicación abre directamente en Registrar documento. Puedes revisar todo esto en Configuración.') }),
            element('div', { className: 'actions' }, [element('a', { className: 'button button-accent button-arrow', attributes: { href: '/' }, text: t('Registrar un documento') })])
        )
    }
    const pending = status.checks.filter((check) => check.state !== 'ok' && check.state !== 'blocked')
    target.replaceChildren(
        element('p', { text: t('El servicio se activa solo en cuanto todo esté correcto. Falta:') }),
        element('ul', { className: 'pending-list' }, pending.map((check) => element('li', {}, [badge([CHECK_TITLE[check.id] ?? check.id, check.state === 'error' ? 'danger' : 'warning']), element('span', { className: 'small', text: ` ${check.detail}` })])))
    )
}

// ---------- wiring ----------

function wire() {
    $('recheck').addEventListener('click', (event) => act(event.currentTarget, $('global-error'), () => api('GET', '/status')))
    $('cancel-access').addEventListener('click', () => {
        editingAccess = false
        $('rpc-url').value = ''
        showMessage($('access-error'), '')
        renderAccess()
    })
    $('access-form').addEventListener('submit', (event) => {
        event.preventDefault()
        const body = {}
        const rpcUrl = $('rpc-url').value.trim()
        // Left empty: keep the saved URL, which the page never receives in full.
        if (rpcUrl !== '' || !status?.access.rpcUrl) body.rpcUrl = rpcUrl
        act(event.submitter, $('access-error'), async () => {
            const next = await api('PUT', '/access', body)
            editingAccess = false
            $('rpc-url').value = ''
            return next
        })
    })
    window.addEventListener('hashchange', () => {
        const id = location.hash.slice(1)
        if (steps().some((step) => step.id === id)) show(id, { focus: true })
    })

    startShell({
        active: 'setup',
        page: t('Puesta en marcha'),
        enter: async () => render(await api('GET', '/status')),
        leave: () => clearTimeout(pollTimer),
    })
}

wire()
