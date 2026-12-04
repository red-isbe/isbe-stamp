// How the service's signing account gets balance for the fees, shared by the setup assistant
// (step 4) and Configuración › Saldo y permisos: the ISBE portal's faucet or a transfer from
// an organisation account, as two options the operator chooses between. Every value from
// the API is rendered with textContent.

import { button, callout, copyable, element } from './shell.js'
import { t } from './i18n.js'

export const FUNDING = { FAUCET: 'faucet', TRANSFER: 'transfer' }

/**
 * Preselected option. The faucet funds the signing key of an active Service DID; an account
 * with only HASH_TIMESTAMP_ROLE is not a DID, so the faucet may not recognise it.
 */
export function defaultFunding(status) {
    return status.mode === 'role' ? FUNDING.TRANSFER : FUNDING.FAUCET
}

const OPTIONS = [
    {
        id: FUNDING.FAUCET,
        title: t('Faucet del portal ISBE'),
        description: t('Pide saldo para la cuenta del servicio en el portal de ISBE. No necesitas ninguna otra cuenta.'),
    },
    {
        id: FUNDING.TRANSFER,
        title: t('Transferencia desde tu organización'),
        description: t('Envía tokens desde una cuenta de tu organización. El servicio prepara la transferencia y esa cuenta la firma fuera de él.'),
    },
]

/** What the faucet needs to recognise the address, for the method in use. */
function faucetNote(status) {
    if (status.mode === 'role') {
        return callout('info', t('El faucet solo entrega saldo a direcciones que ISBE reconoce, como las de un DID de organización o de un Service DID activo. Una cuenta autorizada (ROLE) no tiene DID: si el faucet la rechaza por no reconocerla, usa la transferencia o pide a ISBE que la habilite.'))
    }
    const authorised = ['service-did', 'key-binding'].every((id) => status.checks.find((check) => check.id === id)?.state === 'ok')
    if (!authorised) return callout('warning', t('Completa antes la autorización (paso 3): el faucet reconoce esta dirección por ser la clave de un Service DID activo.'))
    return callout('info', t('El faucet reconoce esta dirección por ser la clave de un Service DID activo. Si tu red todavía no admite Service DIDs en el faucet y lo rechaza, usa la transferencia.'))
}

function faucetPanel(status, recheck) {
    return [
        element('ol', { className: 'steps' }, [
            element('li', { text: t('Abre el portal de ISBE y entra en Faucet.') }),
            element('li', {}, [element('span', { text: `${t('Pega la dirección de la cuenta del servicio:')} ` }), copyable(status.key.address, t('cuenta del servicio'))]),
            element('li', { text: t('Solicita el saldo.') }),
        ]),
        faucetNote(status),
        element('p', { className: 'muted small', text: t('El saldo se detecta solo en cuanto llega. Si ya lo pediste, puedes comprobarlo ahora.') }),
        element('div', { className: 'actions' }, [button(t('Comprobar el saldo'), recheck, { primary: false, small: true, glyph: 'refresh' })]),
    ]
}

/**
 * The two ways to fund the service, as radio cards; only the chosen one's instructions are
 * shown. `selected` and `onSelect` keep the choice in the page; `transfer()` builds the
 * page's own transfer form.
 */
export function fundingChooser(status, { selected, onSelect, transfer, recheck, name = 'funding-method' }) {
    const chosen = selected ?? defaultFunding(status)
    const options = OPTIONS.map((option) => {
        const id = `${name}-${option.id}`
        const radio = element('input', { attributes: { type: 'radio', name, id, value: option.id, ...(option.id === chosen ? { checked: '' } : {}), 'aria-describedby': `${id}-description` } })
        radio.addEventListener('change', () => radio.checked && onSelect(option.id))
        return element('label', { className: 'method-option', attributes: { for: id } }, [
            radio,
            element('span', { className: 'method-radio', attributes: { 'aria-hidden': 'true' } }),
            element('span', { className: 'method-body' }, [
                element('span', { className: 'method-heading' }, [element('span', { className: 'method-title', text: option.title })]),
                element('span', { className: 'method-description', attributes: { id: `${id}-description` } }, [element('span', { text: option.description })]),
            ]),
        ])
    })
    return [
        element('fieldset', { className: 'method-picker' }, [
            element('legend', { className: 'method-legend', text: t('Cómo añadir saldo') }),
            element('p', { className: 'hint', text: t('Elige la opción que prefieras; puedes usar la otra en cualquier momento.') }),
            element('div', { className: 'method-options' }, options),
        ]),
        element('div', { className: 'funding-choice' }, chosen === FUNDING.FAUCET ? faucetPanel(status, recheck) : [transfer()]),
    ]
}
