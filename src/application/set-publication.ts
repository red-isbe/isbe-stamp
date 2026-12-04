import {
    REGISTRATION_KIND,
    REGISTRATION_STATUS,
    publishRegistration,
    unpublishRegistration,
    type EvidenceDocument,
} from '../domain/evidence.js'
import type { Sha256Hex } from '../domain/hash.js'
import type { DocumentStore } from './ports/document-store.js'
import type { EvidenceRepository } from './ports/evidence-repository.js'
import type { Clock } from './ports/system.js'

export const PUBLICATION_OUTCOME = {
    UPDATED: 'updated',
    NOT_FOUND: 'not-found',
    /** Its own hash is not confirmed on-chain: it cannot be published yet. */
    NOT_REGISTERED: 'not-registered',
    /** The file is no longer in the local store: there is nothing to serve. */
    DOCUMENT_MISSING: 'document-missing',
} as const

export type PublicationOutcome = (typeof PUBLICATION_OUTCOME)[keyof typeof PUBLICATION_OUTCOME]

export interface SetPublicationResult {
    outcome: PublicationOutcome
    document: EvidenceDocument | null
}

export interface SetPublicationDependencies {
    repository: EvidenceRepository
    documents: DocumentStore
    clock: Clock
}

/**
 * Operator decision to publish or withdraw one file (the original or the stamped copy,
 * named by its own hash) on the public endpoint. Documents are private by default; this is
 * the only way one becomes downloadable by third parties. Withdrawing is always allowed.
 */
export class SetPublication {
    constructor(private readonly deps: SetPublicationDependencies) {}

    async execute(hash: Sha256Hex, published: boolean): Promise<SetPublicationResult> {
        const document = await this.deps.repository.findByHash(hash)
        if (document === null) return { outcome: PUBLICATION_OUTCOME.NOT_FOUND, document: null }
        const registration = document.original.hash === hash ? document.original : document.stamped
        if (registration === null) return { outcome: PUBLICATION_OUTCOME.NOT_FOUND, document: null }

        let changed = unpublishRegistration(registration)
        if (published) {
            if (registration.status !== REGISTRATION_STATUS.REGISTERED) return { outcome: PUBLICATION_OUTCOME.NOT_REGISTERED, document }
            if ((await this.deps.documents.load(hash)) === null) return { outcome: PUBLICATION_OUTCOME.DOCUMENT_MISSING, document }
            changed = publishRegistration(registration, this.deps.clock.now())
        }
        const updated: EvidenceDocument =
            registration.kind === REGISTRATION_KIND.ORIGINAL ? { ...document, original: changed } : { ...document, stamped: changed }
        await this.deps.repository.save(updated)
        return { outcome: PUBLICATION_OUTCOME.UPDATED, document: updated }
    }
}
