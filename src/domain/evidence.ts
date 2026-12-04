import { InvalidTransitionError } from './errors.js'
import type { Sha256Hex } from './hash.js'
import type { PdfSignatureState, StampPolicy } from './stamp-policy.js'

/**
 * Lifecycle of one on-chain registration. A registration is never «registered»
 * until its transaction is included in a block; a timeout leaves it «pending».
 */
export const REGISTRATION_STATUS = {
    /** Created locally, transaction not sent yet. */
    DRAFT: 'draft',
    /** Transaction sent, inclusion not confirmed (in flight or timed out). */
    PENDING: 'pending',
    /** Transaction included in a block. */
    REGISTERED: 'registered',
    /** Transaction reverted or could not be sent. */
    FAILED: 'failed',
} as const

export type RegistrationStatus =
    (typeof REGISTRATION_STATUS)[keyof typeof REGISTRATION_STATUS]

export const REGISTRATION_KIND = {
    ORIGINAL: 'original',
    STAMPED: 'stamped',
} as const

export type RegistrationKind =
    (typeof REGISTRATION_KIND)[keyof typeof REGISTRATION_KIND]

export interface BlockInclusion {
    transactionHash: string
    blockNumber: bigint
    /** Block timestamp: the evidence date, never the local clock. */
    registeredAt: Date
    /**
     * Address that signed the registering transaction, as recorded on-chain. Null only in
     * records written before Stamp stored it.
     */
    signer: string | null
}

export interface Registration {
    kind: RegistrationKind
    hash: Sha256Hex
    parentHash: Sha256Hex | null
    status: RegistrationStatus
    transactionHash: string | null
    /**
     * Nonce of the last transaction sent. A resubmission reuses it, so a registration never
     * has two transactions that could both be mined.
     */
    nonce: number | null
    inclusion: BlockInclusion | null
    /** True when the hash was already on-chain for this issuer before we sent anything. */
    alreadyRegistered: boolean
    attempts: number
    /** When the last transaction was sent; the retry backoff counts from here. */
    lastSubmittedAt: Date | null
    lastError: string | null
    /**
     * URL under which the entity publishes this file elsewhere. Never set by Stamp:
     * kept for records that carry one. Publication by Stamp is publishedAt.
     */
    publishedUrl: string | null
    /**
     * When the operator chose to publish this exact file on the public endpoint; null =
     * private, the default (spec: privacy by default, explicit publication per document).
     */
    publishedAt: Date | null
}

/** Whether the visual stamp is still owed, done, or will never be produced. */
export const STAMP_STATUS = {
    /** Owed: produced once the original registration is confirmed. */
    PENDING: 'pending',
    /** Stamped PDF generated; its own registration tracks the on-chain part. */
    STAMPED: 'stamped',
    /** Never produced; see stampSkipReason. */
    SKIPPED: 'skipped',
} as const

export type StampStatus = (typeof STAMP_STATUS)[keyof typeof STAMP_STATUS]

export const STAMP_SKIP_REASON = {
    /** P=1 (DocMDP certification or a signature lock): the PDF must not be modified. */
    HASH_ONLY_POLICY: 'hash-only-policy',
    /** P=2 (certification or lock): permits form filling and signing, never annotations. */
    DOCMDP_FORBIDS_ANNOTATIONS: 'docmdp-forbids-annotations',
    /**
     * The uploaded file is already on-chain for this entity as a stamped copy (its record has
     * a parentHash): stamping it again would chain a stamp onto a stamp.
     */
    ALREADY_STAMPED_COPY: 'already-stamped-copy',
    /** The PDF already carries an ISBE stamp and the operator chose not to add another. */
    PRIOR_STAMP_KEPT: 'prior-stamp-kept',
    /** No free space and the certification or lock forbids appending a page. */
    NO_FREE_SPACE: 'no-free-space',
    /** The original PDF is no longer in the local document store. */
    ORIGINAL_DOCUMENT_MISSING: 'original-document-missing',
} as const

export type StampSkipReason = (typeof STAMP_SKIP_REASON)[keyof typeof STAMP_SKIP_REASON]

export interface EvidenceDocument {
    id: string
    fileName: string
    /**
     * DID the registrations are attributed to (did:isbe:...), fixed when the document is
     * created. Null when no ledger is configured: nothing was sent yet.
     */
    issuerDid: string | null
    /**
     * Account the registrations are attributed to when Stamp registers with
     * HASH_TIMESTAMP_ROLE instead of a Service DID; null otherwise. Never set together with
     * issuerDid.
     */
    issuerAccount: string | null
    signatureState: PdfSignatureState
    stampPolicy: StampPolicy
    stampStatus: StampStatus
    stampSkipReason: StampSkipReason | null
    original: Registration
    stamped: Registration | null
    createdAt: Date
}

/** Statuses whose on-chain outcome is still unknown and must be resolved by the retry job. */
export const UNFINISHED_STATUSES: readonly RegistrationStatus[] = [
    REGISTRATION_STATUS.DRAFT,
    REGISTRATION_STATUS.PENDING,
]

/**
 * Work left for the retry job: a registration with unknown outcome, or a stamp still owed
 * on a confirmed original (e.g. Stamp stopped between confirmation and stamping).
 */
export function isUnfinished(document: EvidenceDocument): boolean {
    const unknownOutcome = [document.original, document.stamped].some(
        (registration) =>
            registration !== null && UNFINISHED_STATUSES.includes(registration.status)
    )
    const stampOwed =
        document.stampStatus === STAMP_STATUS.PENDING &&
        document.original.status === REGISTRATION_STATUS.REGISTERED
    return unknownOutcome || stampOwed
}

/**
 * The stamped PDF is delivered only once its own hash is confirmed on-chain: before
 * that, a third party verifying that exact file would get «no consta».
 */
export function isStampedPdfAvailable(document: EvidenceDocument): boolean {
    return document.stamped?.status === REGISTRATION_STATUS.REGISTERED
}

export function skipStamp(document: EvidenceDocument, reason: StampSkipReason): EvidenceDocument {
    return { ...document, stampStatus: STAMP_STATUS.SKIPPED, stampSkipReason: reason }
}

export function draftRegistration(
    kind: RegistrationKind,
    hash: Sha256Hex,
    parentHash: Sha256Hex | null = null
): Registration {
    return {
        kind,
        hash,
        parentHash,
        status: REGISTRATION_STATUS.DRAFT,
        transactionHash: null,
        nonce: null,
        inclusion: null,
        alreadyRegistered: false,
        attempts: 0,
        lastSubmittedAt: null,
        lastError: null,
        publishedUrl: null,
        publishedAt: null,
    }
}

const ALLOWED_TRANSITIONS: Record<
    RegistrationStatus,
    readonly RegistrationStatus[]
> = {
    [REGISTRATION_STATUS.DRAFT]: [
        REGISTRATION_STATUS.PENDING,
        REGISTRATION_STATUS.REGISTERED,
        REGISTRATION_STATUS.FAILED,
    ],
    [REGISTRATION_STATUS.PENDING]: [
        REGISTRATION_STATUS.PENDING,
        REGISTRATION_STATUS.REGISTERED,
        REGISTRATION_STATUS.FAILED,
    ],
    // A failed registration can be retried from scratch.
    [REGISTRATION_STATUS.FAILED]: [REGISTRATION_STATUS.PENDING, REGISTRATION_STATUS.DRAFT],
    [REGISTRATION_STATUS.REGISTERED]: [],
}

function transition(
    registration: Registration,
    to: RegistrationStatus
): void {
    if (!ALLOWED_TRANSITIONS[registration.status].includes(to)) {
        throw new InvalidTransitionError(registration.status, to)
    }
}

export function markSubmitted(
    registration: Registration,
    transactionHash: string,
    submittedAt: Date,
    nonce: number | null = null
): Registration {
    transition(registration, REGISTRATION_STATUS.PENDING)
    return {
        ...registration,
        status: REGISTRATION_STATUS.PENDING,
        transactionHash,
        nonce,
        attempts: registration.attempts + 1,
        lastSubmittedAt: submittedAt,
        lastError: null,
    }
}

/**
 * Exponential backoff between resubmissions of a pending registration: the base
 * delay after the first submission, doubling with every attempt, capped at maxDelayMs.
 */
export function nextSubmissionDue(
    registration: Registration,
    baseDelayMs: number,
    maxDelayMs: number
): Date | null {
    if (registration.lastSubmittedAt === null) return null
    const exponent = Math.max(registration.attempts - 1, 0)
    const delay = Math.min(baseDelayMs * 2 ** exponent, maxDelayMs)
    return new Date(registration.lastSubmittedAt.getTime() + delay)
}

export function markIncluded(
    registration: Registration,
    inclusion: BlockInclusion
): Registration {
    transition(registration, REGISTRATION_STATUS.REGISTERED)
    return {
        ...registration,
        status: REGISTRATION_STATUS.REGISTERED,
        transactionHash: inclusion.transactionHash,
        inclusion,
        lastError: null,
    }
}

/** The pair (hash, issuer) was already on-chain: reuse the existing record, send nothing. */
export function markAlreadyRegistered(
    registration: Registration,
    inclusion: BlockInclusion
): Registration {
    return {
        ...markIncluded(registration, inclusion),
        alreadyRegistered: true,
    }
}

/**
 * Records why the outcome is still unknown without changing the status, e.g. the ledger
 * could not be queried. The retry job resumes draft and pending registrations.
 */
export function noteUnresolved(registration: Registration, reason: string): Registration {
    return { ...registration, lastError: reason }
}

export function markStillPending(
    registration: Registration,
    reason: string
): Registration {
    transition(registration, REGISTRATION_STATUS.PENDING)
    return { ...registration, lastError: reason }
}

/**
 * Operator decision to retry a failed registration: back to draft with a fresh attempt
 * budget. Never automatic, since a failure may be a revert (e.g. missing permission).
 * lastSubmittedAt is kept: it records that a transaction was sent at some point.
 */
export function reopenFailed(registration: Registration): Registration {
    transition(registration, REGISTRATION_STATUS.DRAFT)
    return {
        ...registration,
        status: REGISTRATION_STATUS.DRAFT,
        transactionHash: null,
        nonce: null,
        attempts: 0,
        lastError: null,
    }
}

/**
 * Whether any transaction for this document was ever sent. Until then nothing is
 * attributed to anyone on-chain, so the document is not tied to an issuer yet.
 */
export function wasEverSent(document: EvidenceDocument): boolean {
    return [document.original, document.stamped].some(
        (registration) =>
            registration !== null &&
            (registration.lastSubmittedAt !== null || registration.transactionHash !== null || registration.inclusion !== null)
    )
}

export function markFailed(
    registration: Registration,
    reason: string
): Registration {
    transition(registration, REGISTRATION_STATUS.FAILED)
    return {
        ...registration,
        status: REGISTRATION_STATUS.FAILED,
        lastError: reason,
    }
}

export class PublicationNotAllowedError extends Error {
    constructor(readonly hash: Sha256Hex, readonly status: RegistrationStatus) {
        super(`Only a registered file can be published: ${hash} is ${status}`)
        this.name = 'PublicationNotAllowedError'
    }
}

/**
 * Publishes one file (the original or the stamped copy, each on its own) on the public
 * endpoint. Only once its own hash is confirmed on-chain: before that a verifier would
 * download a file the chain does not back. Publishing again keeps the first date.
 */
export function publishRegistration(registration: Registration, at: Date): Registration {
    if (registration.status !== REGISTRATION_STATUS.REGISTERED) {
        throw new PublicationNotAllowedError(registration.hash, registration.status)
    }
    return registration.publishedAt === null ? { ...registration, publishedAt: at } : registration
}

/** Withdraws the file from the public endpoint; the on-chain evidence is not affected. */
export function unpublishRegistration(registration: Registration): Registration {
    return { ...registration, publishedAt: null }
}

/** Whether the public endpoint may hand out this exact file. */
export function isPubliclyDownloadable(registration: Registration | null): boolean {
    return registration !== null && registration.status === REGISTRATION_STATUS.REGISTERED && registration.publishedAt !== null
}
