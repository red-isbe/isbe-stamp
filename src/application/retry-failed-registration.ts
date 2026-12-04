import {
    REGISTRATION_KIND,
    REGISTRATION_STATUS,
    reopenFailed,
    type EvidenceDocument,
    type RegistrationKind,
} from '../domain/evidence.js'
import type { Sha256Hex } from '../domain/hash.js'
import {
    EvidenceRegistrar,
    type EvidenceRegistrarDependencies,
    type EvidenceRegistrarSettings,
} from './evidence-registrar.js'

export const RETRY_FAILED_OUTCOME = {
    /** The registration was reopened and submitted again; see the document for the result. */
    RETRIED: 'retried',
    NOT_FOUND: 'not-found',
    /** Only failed registrations can be retried by the operator. */
    NOT_FAILED: 'not-failed',
} as const

export type RetryFailedOutcome = (typeof RETRY_FAILED_OUTCOME)[keyof typeof RETRY_FAILED_OUTCOME]

export interface RetryFailedResult {
    outcome: RetryFailedOutcome
    document: EvidenceDocument | null
}

/**
 * Operator-triggered retry of a failed registration, identified by its original or stamped
 * hash. Failures are never retried automatically: one may be a revert caused by missing
 * permissions, and resending would only hammer the network.
 */
export class RetryFailedRegistration {
    private readonly registrar: EvidenceRegistrar

    constructor(
        private readonly deps: EvidenceRegistrarDependencies,
        settings: EvidenceRegistrarSettings
    ) {
        this.registrar = new EvidenceRegistrar(deps, settings)
    }

    async execute(hash: Sha256Hex): Promise<RetryFailedResult> {
        const document = await this.deps.repository.findByHash(hash)
        if (document === null) return { outcome: RETRY_FAILED_OUTCOME.NOT_FOUND, document: null }

        const kind: RegistrationKind =
            document.original.hash === hash ? REGISTRATION_KIND.ORIGINAL : REGISTRATION_KIND.STAMPED
        const registration = kind === REGISTRATION_KIND.ORIGINAL ? document.original : document.stamped
        if (registration?.status !== REGISTRATION_STATUS.FAILED) {
            return { outcome: RETRY_FAILED_OUTCOME.NOT_FAILED, document }
        }

        const reopened: EvidenceDocument =
            kind === REGISTRATION_KIND.ORIGINAL
                ? { ...document, original: reopenFailed(registration) }
                : { ...document, stamped: reopenFailed(registration) }
        await this.deps.repository.save(reopened)

        const registered = await this.registrar.register(reopened, kind)
        return {
            outcome: RETRY_FAILED_OUTCOME.RETRIED,
            document: await this.registrar.finishOwedStamp(registered),
        }
    }
}
