import {
    REGISTRATION_KIND,
    isUnfinished,
    type EvidenceDocument,
} from '../domain/evidence.js'
import {
    EvidenceRegistrar,
    type EvidenceRegistrarDependencies,
    type EvidenceRegistrarSettings,
} from './evidence-registrar.js'

export interface RetryPendingSummary {
    /** Documents with an unfinished registration at the start of the run. */
    checked: number
    /** Documents left with nothing unfinished after the run. */
    completed: number
    /** Documents that still have a draft or pending registration. */
    stillPending: number
    /** Documents whose processing threw; they are retried on the next run. */
    errored: number
}

/**
 * Resolves registrations left in draft or pending state: crashes before sending,
 * transactions not confirmed within the timeout, or originals confirmed after the
 * upload request returned, whose stamp is generated now. Meant to run periodically.
 */
export class RetryPendingRegistrations {
    private readonly registrar: EvidenceRegistrar

    constructor(
        private readonly deps: EvidenceRegistrarDependencies,
        settings: EvidenceRegistrarSettings
    ) {
        this.registrar = new EvidenceRegistrar(deps, settings)
    }

    async execute(): Promise<RetryPendingSummary> {
        const unfinished = await this.deps.repository.findUnfinished()
        const summary: RetryPendingSummary = {
            checked: unfinished.length,
            completed: 0,
            stillPending: 0,
            errored: 0,
        }
        // Sequential on purpose: submissions share one signing key and one nonce sequence.
        for (const document of unfinished) {
            try {
                const result = await this.process(document)
                if (isUnfinished(result)) summary.stillPending++
                else summary.completed++
            } catch {
                summary.errored++
            }
        }
        return summary
    }

    private async process(document: EvidenceDocument): Promise<EvidenceDocument> {
        const current = await this.registrar.resume(document, REGISTRATION_KIND.ORIGINAL)

        if (current.stamped !== null) {
            return this.registrar.resume(current, REGISTRATION_KIND.STAMPED)
        }
        return this.registrar.finishOwedStamp(current)
    }
}
