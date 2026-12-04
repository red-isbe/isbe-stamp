import {
    REGISTRATION_KIND,
    REGISTRATION_STATUS,
    STAMP_SKIP_REASON,
    STAMP_STATUS,
    draftRegistration,
    isStampedPdfAvailable,
    skipStamp,
    markAlreadyRegistered,
    markFailed,
    markIncluded,
    markStillPending,
    noteUnresolved,
    markSubmitted,
    nextSubmissionDue,
    wasEverSent,
    type BlockInclusion,
    type EvidenceDocument,
    type Registration,
    type RegistrationKind,
    type StampSkipReason,
} from '../domain/evidence.js'
import type { Sha256Hex } from '../domain/hash.js'
import { isVisualStampPolicy } from '../domain/stamp-policy.js'
import type { DocumentStore } from './ports/document-store.js'
import {
    INCLUSION_OUTCOME,
    NonceAlreadyUsedError,
    type EvidenceLedger,
    type InclusionResult,
    type OwnRecord,
    type PreviousSubmission,
    type SubmittedTransaction,
} from './ports/evidence-ledger.js'
import type { EvidenceRepository } from './ports/evidence-repository.js'
import type { IssuerRecordLookup } from './ports/issuer-record-lookup.js'
import { STAMP_OUTCOME, type PdfStamper } from './ports/pdf.js'
import type { Clock, DocumentHasher } from './ports/system.js'
import { REGISTER_EVIDENCE_WARNING, type RegisterEvidenceWarning } from './warnings.js'

export interface EvidenceRegistrarDependencies {
    ledger: EvidenceLedger
    repository: EvidenceRepository
    stamper: PdfStamper
    documents: DocumentStore
    hasher: DocumentHasher
    clock: Clock
    /**
     * Reads a hash under the identity a record names, whoever Stamp acts for now. Without it,
     * a registration sent for another identity can never be confirmed, only waited out.
     */
    issuerRecords?: IssuerRecordLookup
}

export interface EvidenceRegistrarSettings {
    /** Read on every stamp: it depends on the ISBE network, known once the setup has run. */
    verificationBaseUrl(): string
    inclusionTimeoutMs: number
    /** Submissions of one registration before giving up and marking it failed. */
    maxAttempts: number
    /** Wait after the first submission before resending; doubles with every attempt. */
    retryBaseDelayMs: number
    /** Upper bound of the wait between resubmissions. */
    retryMaxDelayMs: number
}

export interface StampStep {
    document: EvidenceDocument
    /** Stamped PDF; null when no stamp was produced. */
    stampedPdf: Uint8Array | null
    warnings: RegisterEvidenceWarning[]
}

export function buildVerificationUrl(baseUrl: string, hash: Sha256Hex): string {
    return `${baseUrl.replace(/\/+$/, '')}/${hash}`
}

/**
 * On-chain registration and stamping steps shared by the upload flow and the pending
 * retry job, so both follow exactly the same rules. Every state change is persisted
 * before the next step, so a crash never loses a sent transaction.
 */
export class EvidenceRegistrar {
    constructor(
        private readonly deps: EvidenceRegistrarDependencies,
        private readonly settings: EvidenceRegistrarSettings
    ) {}

    /** First registration attempt: reuses an existing on-chain record when there is one. */
    async register(current: EvidenceDocument, kind: RegistrationKind): Promise<EvidenceDocument> {
        const document = await this.withCurrentIssuer(current)
        const registration = registrationOf(document, kind)
        if (!this.actsForIssuerOf(document)) return this.registerForRecordedIssuer(document, registration)
        let existing: OwnRecord | null
        try {
            existing = await this.deps.ledger.findOwnRegistration(registration.hash)
        } catch (error) {
            // Node unreachable or refusing the query: nothing was sent, so the registration
            // stays a draft for the retry job instead of failing the operator's request.
            return this.update(
                document,
                noteUnresolved(registration, `Ledger unavailable: ${describeError(error)}`)
            )
        }
        if (existing !== null) {
            const { parentHash, ...inclusion } = existing
            if (registration.kind === REGISTRATION_KIND.ORIGINAL && parentHash != null && document.stampStatus === STAMP_STATUS.PENDING) {
                // Uploaded as an original, but on-chain it is this entity's stamped copy of
                // parentHash: stamping it again would silently chain a stamp onto a stamp.
                const asCopy: Registration = { ...markAlreadyRegistered(registration, inclusion), parentHash }
                return this.update(skipStamp(document, STAMP_SKIP_REASON.ALREADY_STAMPED_COPY), asCopy)
            }
            return this.update(document, markAlreadyRegistered(registration, inclusion))
        }
        return this.submit(document, registration)
    }

    /**
     * Resolves a draft or pending registration. The hash is looked up first, so a
     * transaction that made it on-chain is never sent twice. A pending one is only resent
     * once its backoff has elapsed; until then each run just checks the chain.
     */
    async resume(current: EvidenceDocument, kind: RegistrationKind): Promise<EvidenceDocument> {
        const registration = registrationOf(current, kind)
        if (registration.status === REGISTRATION_STATUS.DRAFT) {
            return this.register(current, kind)
        }
        const document = current
        if (registration.status !== REGISTRATION_STATUS.PENDING) return document
        if (!this.actsForIssuerOf(document)) return this.resumeForRecordedIssuer(document, registration)

        const onChain = await this.deps.ledger.findOwnRegistration(registration.hash)
        if (onChain !== null) return this.update(document, markIncluded(registration, inclusionOf(onChain)))

        const due = nextSubmissionDue(registration, this.settings.retryBaseDelayMs, this.settings.retryMaxDelayMs)
        if (due !== null && this.deps.clock.now() < due) return document

        if (registration.transactionHash !== null) {
            const result = await this.deps.ledger.awaitInclusion(
                registration.transactionHash,
                this.settings.inclusionTimeoutMs
            )
            if (result.outcome !== INCLUSION_OUTCOME.TIMED_OUT) {
                return this.update(document, applyInclusion(registration, result))
            }
        }
        if (registration.attempts >= this.settings.maxAttempts) {
            return this.update(
                document,
                markFailed(registration, `Not included after ${registration.attempts} attempts`)
            )
        }
        return this.submit(document, registration, previousSubmission(registration))
    }

    /**
     * Stamps the original PDF and registers the stamped hash chained to the original.
     * Requires a confirmed original: the stamp shows its transaction and block time.
     */
    async stampAndRegister(document: EvidenceDocument, originalPdf: Uint8Array): Promise<StampStep> {
        const warnings: RegisterEvidenceWarning[] = []
        if (document.stampStatus === STAMP_STATUS.SKIPPED && document.stampSkipReason !== null) {
            const warning = SKIP_WARNING[document.stampSkipReason]
            if (warning !== undefined) warnings.push(warning)
            return { document, stampedPdf: null, warnings }
        }
        if (!isVisualStampPolicy(document.stampPolicy) || document.stampStatus !== STAMP_STATUS.PENDING) {
            return { document, stampedPdf: null, warnings }
        }
        const { inclusion } = document.original
        if (inclusion === null) {
            warnings.push(
                document.original.status === REGISTRATION_STATUS.FAILED
                    ? REGISTER_EVIDENCE_WARNING.ORIGINAL_FAILED
                    : REGISTER_EVIDENCE_WARNING.ORIGINAL_NOT_REGISTERED
            )
            return { document, stampedPdf: null, warnings }
        }

        const stamp = await this.deps.stamper.stamp(
            originalPdf,
            {
                verificationUrl: buildVerificationUrl(
                    this.settings.verificationBaseUrl(),
                    document.original.hash
                ),
                transactionHash: inclusion.transactionHash,
                registeredAt: inclusion.registeredAt,
            },
            document.stampPolicy
        )
        if (stamp.pdf === null) {
            warnings.push(REGISTER_EVIDENCE_WARNING.NO_FREE_SPACE_FOR_STAMP)
            const skipped = skipStamp(document, STAMP_SKIP_REASON.NO_FREE_SPACE)
            await this.deps.repository.save(skipped)
            return { document: skipped, stampedPdf: null, warnings }
        }
        if (stamp.outcome === STAMP_OUTCOME.APPENDED_PAGE) {
            warnings.push(REGISTER_EVIDENCE_WARNING.STAMP_ON_APPENDED_PAGE)
        }

        const stampedHash = this.deps.hasher.sha256(stamp.pdf)
        await this.deps.documents.save(stampedHash, stamp.pdf)
        const withDraft: EvidenceDocument = {
            ...document,
            stampStatus: STAMP_STATUS.STAMPED,
            stamped: draftRegistration(REGISTRATION_KIND.STAMPED, stampedHash, document.original.hash),
        }
        await this.deps.repository.save(withDraft)
        const registered = await this.register(withDraft, REGISTRATION_KIND.STAMPED)
        if (isStampedPdfAvailable(registered)) {
            return { document: registered, stampedPdf: stamp.pdf, warnings }
        }
        // Kept in the store, but never handed out until its own hash is confirmed.
        warnings.push(
            registered.stamped?.status === REGISTRATION_STATUS.FAILED
                ? REGISTER_EVIDENCE_WARNING.STAMPED_FAILED
                : REGISTER_EVIDENCE_WARNING.STAMPED_NOT_REGISTERED
        )
        return { document: registered, stampedPdf: null, warnings }
    }

    /**
     * Produces a stamp owed on a confirmed original, loading the original PDF from the
     * local store. Without it the stamp is skipped so nobody retries it forever.
     */
    async finishOwedStamp(document: EvidenceDocument): Promise<EvidenceDocument> {
        const owed =
            document.stampStatus === STAMP_STATUS.PENDING &&
            document.original.status === REGISTRATION_STATUS.REGISTERED
        if (!owed) return document

        const pdf = await this.deps.documents.load(document.original.hash)
        if (pdf === null) {
            const skipped = skipStamp(document, STAMP_SKIP_REASON.ORIGINAL_DOCUMENT_MISSING)
            await this.deps.repository.save(skipped)
            return skipped
        }
        return (await this.stampAndRegister(document, pdf)).document
    }

    /**
     * A document nothing was ever sent for (e.g. uploaded while the ledger was unconfigured)
     * is not attributed to anyone yet: it adopts the DID Stamp acts for now.
     */
    private async withCurrentIssuer(document: EvidenceDocument): Promise<EvidenceDocument> {
        const { issuerDid, issuerAccount } = this.deps.ledger
        if (this.actsForIssuerOf(document) || wasEverSent(document)) return document
        const adopted: EvidenceDocument = { ...document, issuerDid, issuerAccount }
        await this.deps.repository.save(adopted)
        return adopted
    }

    /** Same identity, of the same kind: a DID and an account never stand for each other. */
    private actsForIssuerOf(document: EvidenceDocument): boolean {
        return document.issuerDid === this.deps.ledger.issuerDid && document.issuerAccount === this.deps.ledger.issuerAccount
    }

    /*
     * A document is only ever registered for the identity it was created with. If Stamp now
     * acts for another one (its key or registration mode changed), sending would attribute
     * the evidence to an identity the local record does not name. Nothing is sent then, but
     * a transaction already sent for the recorded identity may still be mined: the chain is
     * read under that identity before anything is given up.
     */

    /** A draft (or a reopened failure) for another identity: confirmed if that one has it, never sent. */
    private async registerForRecordedIssuer(document: EvidenceDocument, registration: Registration): Promise<EvidenceDocument> {
        const lookup = await this.findForRecordedIssuer(document, registration)
        if (lookup.found !== null) return this.update(document, lookup.found)
        if (lookup.error !== null) return this.update(document, noteUnresolved(registration, lookup.error))
        return this.update(document, markFailed(registration, `${this.issuerChange(document)}: not sent`))
    }

    /**
     * A pending registration whose transaction went out for the recorded identity. It is
     * confirmed if the chain has it under that identity, and failed only once the longest
     * resubmission backoff has passed without it; it is never resent as the current identity.
     */
    private async resumeForRecordedIssuer(document: EvidenceDocument, registration: Registration): Promise<EvidenceDocument> {
        const lookup = await this.findForRecordedIssuer(document, registration)
        if (lookup.found !== null) return this.update(document, lookup.found)
        const change = this.issuerChange(document)
        const sentAt = registration.lastSubmittedAt
        const giveUpAt = sentAt === null ? null : sentAt.getTime() + this.settings.retryMaxDelayMs
        if (lookup.error === null && (giveUpAt === null || this.deps.clock.now().getTime() >= giveUpAt)) {
            return this.update(document, markFailed(registration, `${change}: sent as ${recordedName(document)} but not included, and not resent`))
        }
        const reason = lookup.error ?? `${change}: sent as ${recordedName(document)}, waiting for that transaction (not resent)`
        return this.update(document, noteUnresolved(registration, reason))
    }

    private async findForRecordedIssuer(
        document: EvidenceDocument,
        registration: Registration
    ): Promise<{ found: Registration | null; error: string | null }> {
        const lookup = this.deps.issuerRecords
        if (lookup === undefined) return { found: null, error: null }
        try {
            const record = await lookup.findRegistrationOf(registration.hash, document)
            if (record === null) return { found: null, error: null }
            const { transactionHash, ...block } = record
            const inclusion = { ...block, transactionHash: transactionHash ?? registration.transactionHash ?? '' }
            return { found: markIncluded(registration, inclusion), error: null }
        } catch (error) {
            return { found: null, error: `Ledger unavailable: ${describeError(error)}` }
        }
    }

    private issuerChange(document: EvidenceDocument): string {
        const current = issuerName(this.deps.ledger.issuerDid, this.deps.ledger.issuerAccount)
        return `Recorded for ${recordedName(document)}, but Stamp now acts for ${current}`
    }

    /**
     * Sends the registration. A resubmission replaces the previous transaction (same nonce);
     * if that nonce went to another transaction, the chain is checked before a fresh send.
     */
    private async submit(
        document: EvidenceDocument,
        registration: Registration,
        replacing: PreviousSubmission | null = null
    ): Promise<EvidenceDocument> {
        const { ledger } = this.deps
        let submitted: SubmittedTransaction
        try {
            submitted = await ledger.submitRegistration(registration.hash, registration.parentHash, replacing)
        } catch (error) {
            if (!(error instanceof NonceAlreadyUsedError)) {
                return this.update(document, markFailed(registration, describeError(error)))
            }
            const onChain = await ledger.findOwnRegistration(registration.hash)
            if (onChain !== null) return this.update(document, markIncluded(registration, inclusionOf(onChain)))
            return this.submit(document, registration)
        }
        const pending = markSubmitted(registration, submitted.transactionHash, this.deps.clock.now(), submitted.nonce)
        const saved = await this.update(document, pending)

        let result: InclusionResult
        try {
            result = await this.deps.ledger.awaitInclusion(
                submitted.transactionHash,
                this.settings.inclusionTimeoutMs
            )
        } catch (error) {
            // The transaction is out and its hash persisted: losing the node now only means the
            // outcome is unknown. It stays pending for the retry job, never an operator error.
            return this.update(saved, markStillPending(pending, `Inclusion unknown: ${describeError(error)}`))
        }
        return this.update(saved, applyInclusion(pending, result))
    }

    private async update(document: EvidenceDocument, registration: Registration): Promise<EvidenceDocument> {
        const updated: EvidenceDocument =
            registration.kind === REGISTRATION_KIND.ORIGINAL
                ? { ...document, original: registration }
                : { ...document, stamped: registration }
        await this.deps.repository.save(updated)
        return updated
    }
}

/** Why no stamp was produced, as the operator is told right after uploading. */
const SKIP_WARNING: Partial<Record<StampSkipReason, RegisterEvidenceWarning>> = {
    [STAMP_SKIP_REASON.HASH_ONLY_POLICY]: REGISTER_EVIDENCE_WARNING.DOCMDP_NO_CHANGES,
    [STAMP_SKIP_REASON.DOCMDP_FORBIDS_ANNOTATIONS]: REGISTER_EVIDENCE_WARNING.DOCMDP_FORBIDS_ANNOTATIONS,
    [STAMP_SKIP_REASON.ALREADY_STAMPED_COPY]: REGISTER_EVIDENCE_WARNING.ALREADY_STAMPED_COPY,
    [STAMP_SKIP_REASON.PRIOR_STAMP_KEPT]: REGISTER_EVIDENCE_WARNING.PRIOR_STAMP_KEPT,
}

/** The block facts alone: the parentHash of an own record is not part of an inclusion. */
function inclusionOf(record: OwnRecord): BlockInclusion {
    const { parentHash: _parentHash, ...inclusion } = record
    return inclusion
}

function registrationOf(document: EvidenceDocument, kind: RegistrationKind): Registration {
    const registration = kind === REGISTRATION_KIND.ORIGINAL ? document.original : document.stamped
    if (registration === null) {
        throw new Error(`Missing ${kind} registration for ${document.id}`)
    }
    return registration
}

function previousSubmission(registration: Registration): PreviousSubmission | null {
    return registration.transactionHash === null || registration.nonce === null
        ? null
        : { transactionHash: registration.transactionHash, nonce: registration.nonce }
}

function applyInclusion(pending: Registration, result: InclusionResult): Registration {
    switch (result.outcome) {
        case INCLUSION_OUTCOME.INCLUDED:
            return result.inclusion === null
                ? markStillPending(pending, 'Inclusion reported without block data')
                : markIncluded(pending, result.inclusion)
        case INCLUSION_OUTCOME.REVERTED:
            return markFailed(pending, result.reason ?? 'Transaction reverted')
        case INCLUSION_OUTCOME.TIMED_OUT:
            return markStillPending(pending, result.reason ?? 'Inclusion timed out')
    }
}

/**
 * Stored in the record and shown to the operator. Chain clients attach the request (with the
 * RPC URL, which may carry an access key) to `message`; `shortMessage` is the reason alone.
 */
function describeError(error: unknown): string {
    if (error instanceof Error) {
        return 'shortMessage' in error && typeof error.shortMessage === 'string' ? error.shortMessage : error.message
    }
    return String(error)
}

function issuerName(did: string | null, account: string | null): string {
    if (did !== null) return did
    return account === null ? 'no DID' : `account ${account}`
}

function recordedName(document: EvidenceDocument): string {
    return issuerName(document.issuerDid, document.issuerAccount)
}
