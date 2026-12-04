// How the service is authorised to register evidence, shared by the setup assistant (step 3)
// and Configuración: the method picker and the authorised-account (ROLE) panel. Every value
// from the API is rendered with textContent.

import { badge, button, callout, copyable, details, element, shortHash } from './shell.js'
import { t } from './i18n.js'

export const MODE = { SERVICE_DID: 'service-did', ROLE: 'role' }

/** keccak256('isbe.contracts.role.hash.timestamp'), shown in the technical details only. */
const HASH_TIMESTAMP_ROLE = '0x3bb8341caefb6dc4800c130d6d6d2789f8c4e534bc168ff9a7eda2e2831a721f'

export const METHODS = [
    {
        mode: MODE.SERVICE_DID,
        title: t('Service DID'),
        recommended: true,
        description: t('Registra evidencias en nombre de tu organización mediante un Service DID. No requiere permisos adicionales de notarización.'),
        attribution: t('Las evidencias se vinculan al DID de tu organización.'),
    },
    {
        mode: MODE.ROLE,
        title: t('Cuenta autorizada (ROLE)'),
        recommended: false,
        description: t('Registra evidencias directamente con una cuenta autorizada. No requiere DID.'),
        attribution: t('Las evidencias se vinculan a la dirección Ethereum firmante.'),
    },
]

export function methodTitle(mode) {
    return METHODS.find((method) => method.mode === mode)?.title ?? mode
}

/** The checks that authorise the service, for each method. */
export function authorizationChecks(mode) {
    return mode === MODE.ROLE ? ['role'] : ['service-did', 'key-binding', 'entity']
}

export const AUTH_STATE = {
    UNCONFIGURED: { key: 'unconfigured', label: t('Sin configurar'), tone: 'neutral' },
    CHECKING: { key: 'checking', label: t('Comprobando…'), tone: 'neutral' },
    AUTHORIZED: { key: 'authorized', label: t('Autorizado'), tone: 'success' },
    REQUIRED: { key: 'required', label: t('Autorización necesaria'), tone: 'warning' },
    WAITING: { key: 'waiting', label: t('Esperando a la red'), tone: 'warning' },
    ERROR: { key: 'error', label: t('Error'), tone: 'danger' },
}

/**
 * One state out of the method's checks. A missing role is "authorisation required"; a node
 * that fails or a contract that is not compatible is an error, never a missing permission.
 */
export function authorizationState(status) {
    const checks = authorizationChecks(status.mode).map((id) => status.checks.find((check) => check.id === id) ?? { id, state: 'blocked' })
    if (checks.every((check) => check.state === 'ok')) return AUTH_STATE.AUTHORIZED
    if (checks.some((check) => check.state === 'error')) return AUTH_STATE.ERROR
    if (checks.some((check) => check.state === 'waiting')) return AUTH_STATE.WAITING
    // The authorisation cannot be checked until the network and the contract answer.
    if (['access', 'network', 'contract'].some((id) => status.checks.find((check) => check.id === id)?.state === 'error')) return AUTH_STATE.ERROR
    const missing = checks.find((check) => check.state === 'missing')
    if (missing === undefined) return AUTH_STATE.UNCONFIGURED
    if (missing.id === 'service-did' && (status.candidates ?? []).length === 0) return AUTH_STATE.UNCONFIGURED
    return AUTH_STATE.REQUIRED
}

function statePill(state) {
    return element('span', { className: `pill pill-${state.tone}` }, [
        element('span', { className: `status-dot status-${state.tone}${state.key === 'checking' ? ' is-pulsing' : ''}`, attributes: { 'aria-hidden': 'true' } }),
        document.createTextNode(state.label),
    ])
}

/**
 * Radio cards to choose the method. `apply(mode)` saves it and renders the new status; while
 * registrations are enabled a change asks for confirmation first, since it stops them until
 * the new method is authorised. Fixed in .env: shown, not editable.
 */
export function methodPicker(status, { apply, name = 'registration-mode', legendHidden = false }) {
    const locked = status.modeSource === 'env'
    const active = status.ready || Boolean(status.completedAt)
    const current = authorizationState(status)
    const confirmation = element('div', { className: 'method-confirm', attributes: { 'aria-live': 'polite' } })
    const radios = []
    const pills = new Map()

    const reset = () => {
        for (const radio of radios) radio.checked = radio.value === status.mode
        confirmation.replaceChildren()
    }
    const choose = async (mode) => {
        for (const radio of radios) radio.disabled = true
        pills.get(mode)?.replaceChildren(statePill(AUTH_STATE.CHECKING))
        let applied = false
        try {
            applied = (await apply(mode)) !== false
        } finally {
            // A successful apply renders a new picker; after a failure, show the method in use again.
            if (!applied) {
                for (const radio of radios) radio.disabled = locked
                pills.get(mode)?.replaceChildren()
                pills.get(status.mode)?.replaceChildren(statePill(current))
                reset()
            }
        }
    }

    const options = METHODS.map((method) => {
        const id = `${name}-${method.mode}`
        const radio = element('input', { attributes: { type: 'radio', name, id, value: method.mode, ...(method.mode === status.mode ? { checked: '' } : {}), ...(locked ? { disabled: '' } : {}), 'aria-describedby': `${id}-description` } })
        radios.push(radio)
        const pill = element('span', { className: 'method-state' }, [method.mode === status.mode ? statePill(current) : null])
        pills.set(method.mode, pill)
        radio.addEventListener('change', () => {
            if (!radio.checked || method.mode === status.mode) return confirmation.replaceChildren()
            if (!active) return choose(method.mode)
            confirmation.replaceChildren(
                callout('warning', t('Cambiar a «{method}» detiene los nuevos registros hasta que este método esté autorizado.', { method: method.title }), [
                    element('p', { className: 'small', text: t('Las evidencias ya registradas no cambian: conservan su atribución. Los registros pendientes del método anterior no se reenvían con el nuevo.') }),
                    element('div', { className: 'actions' }, [
                        button(t('Cambiar a «{method}»', { method: method.title }), () => choose(method.mode), { small: true }),
                        button(t('Cancelar'), reset, { small: true, primary: false }),
                    ]),
                ])
            )
        })
        return element('label', { className: `method-option${method.mode === status.mode ? ' is-current' : ''}`, attributes: { for: id } }, [
            radio,
            element('span', { className: 'method-radio', attributes: { 'aria-hidden': 'true' } }),
            element('span', { className: 'method-body' }, [
                element('span', { className: 'method-heading' }, [element('span', { className: 'method-title', text: method.title }), method.recommended ? badge([t('Recomendado'), 'info']) : null, pill]),
                element('span', { className: 'method-description', attributes: { id: `${id}-description` } }, [
                    element('span', { text: method.description }),
                    element('span', { className: 'method-attribution', text: method.attribution }),
                ]),
            ]),
        ])
    })

    return element('fieldset', { className: 'method-picker' }, [
        element('legend', { className: legendHidden ? 'sr-only' : 'method-legend', text: t('Método de autorización') }),
        element('p', { className: 'hint', text: t('Selecciona cómo quieres registrar evidencias en ISBE.') }),
        element('div', { className: 'method-options' }, options),
        locked ? element('p', { className: 'hint', text: t('Fijado en el archivo .env (REGISTRATION_MODE). Para cambiarlo, edítalo allí y reinicia el servicio.') }) : null,
        confirmation,
    ])
}

/** What to send to whoever administers the evidence registry: everything they need to grant the role. */
export function roleRequest(status) {
    return [
        t('Solicitud de alta en el registro de evidencias de ISBE'),
        t('Cuenta (sin DID): {account}', { account: status.key.address }),
        t('Registro de evidencias: {address}', { address: status.access.contractAddress }),
        t('Red (chain id): {chainId}', { chainId: status.access.chainId }),
        t('Permiso solicitado: {role}', { role: 'HASH_TIMESTAMP_ROLE' }),
    ].join('\n')
}

/**
 * The authorised-account method: the signing account from the service credentials, whether
 * it holds HASH_TIMESTAMP_ROLE itself, and what to do when it does not. Never grants it.
 */
export function accountAuthorization(status, { recheck }) {
    const role = status.checks.find((check) => check.id === 'role') ?? { state: 'blocked', detail: '' }
    const parts = [
        element('p', { text: t('El servicio registra con su propia cuenta firmante, la de sus credenciales (paso 2). Las evidencias quedan vinculadas a esa dirección; no se usa ningún DID.') }),
        details([
            [t('Cuenta firmante'), copyable(status.key.address, t('cuenta firmante'))],
            status.access.contractAddress && [t('Registro de evidencias'), copyable(status.access.contractAddress, t('dirección del registro de evidencias'))],
            status.access.chainId && [t('Red'), t('Chain id {chainId}', { chainId: status.access.chainId })],
        ]),
    ]
    const recheckButton = button(t('Comprobar de nuevo'), recheck, { primary: false, small: true, glyph: 'refresh' })
    if (role.state === 'ok') {
        parts.push(callout('success', t('Cuenta autorizada: tiene HASH_TIMESTAMP_ROLE en este registro de evidencias.')))
    } else if (role.state === 'missing') {
        parts.push(
            callout('warning', t('Esta cuenta todavía no puede registrar evidencias. Pide a un administrador del registro de evidencias de ISBE que conceda HASH_TIMESTAMP_ROLE a la dirección firmante; este servicio nunca se lo concede a sí mismo.'), [
                element('div', { className: 'request-box' }, [element('pre', { className: 'document', text: roleRequest(status) }), copyable(roleRequest(status), t('solicitud de permiso'), t('Copiar la solicitud'))]),
                element('p', { className: 'small', text: t('Cuando te confirmen que está concedido, compruébalo de nuevo. También se comprueba solo cada medio minuto.') }),
                element('div', { className: 'actions' }, [recheckButton]),
            ])
        )
    } else if (role.state === 'error') {
        parts.push(
            callout('danger', role.detail, [
                element('p', { className: 'small', text: t('No se pudo saber si la cuenta está autorizada: no significa que le falte el permiso. Revisa la conexión y compruébalo de nuevo.') }),
                element('div', { className: 'actions' }, [recheckButton]),
            ])
        )
    } else {
        const network = ['access', 'network', 'contract'].map((id) => status.checks.find((check) => check.id === id)).find((check) => check && check.state !== 'ok')
        parts.push(
            network?.state === 'error'
                ? callout('danger', network.detail, [element('p', { className: 'small', text: t('El permiso se comprueba en cuanto la conexión con ISBE funcione.') })])
                : element('p', { className: 'muted', text: t('El permiso se comprueba en cuanto la conexión con ISBE funcione.') })
        )
    }
    parts.push(
        element('details', { className: 'disclosure' }, [
            element('summary', { text: t('Detalles técnicos') }),
            element('p', { className: 'small muted', text: t('Se consulta getRolesByAccount en el proxy EvidenceRegistry configurado: solo cuenta un HASH_TIMESTAMP_ROLE concedido directamente a esta dirección, nunca uno heredado de un DID. Cada evidencia se registra con registerEvidenceWithRole.') }),
            details([[t('Rol'), copyable(HASH_TIMESTAMP_ROLE, 'HASH_TIMESTAMP_ROLE', shortHash(HASH_TIMESTAMP_ROLE, 10, 6))]]),
        ])
    )
    return parts
}
