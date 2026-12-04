import {
    INCLUSION_OUTCOME,
    NonceAlreadyUsedError,
    type EvidenceLedger,
    type PreviousSubmission,
    type InclusionOutcome,
    type InclusionResult,
    type OwnRecord,
    type SubmittedTransaction,
} from '../../src/application/ports/evidence-ledger.js'
import { OWNER_KIND, type EvidenceRegistryReader, type OnChainEvidence, type OnChainEvidencePage, type RecordOwner } from '../../src/application/ports/evidence-registry-reader.js'
import type { DocumentStore } from '../../src/application/ports/document-store.js'
import type { IssuerRecord, IssuerRecordLookup, RecordedIssuer } from '../../src/application/ports/issuer-record-lookup.js'
import type {
    EvidencePage,
    EvidencePageRequest,
    EvidenceRepository,
} from '../../src/application/ports/evidence-repository.js'
import {
    STAMP_OUTCOME,
    type PdfInspection,
    type PdfInspector,
    type PdfStamper,
    type StampContent,
    type StampMarkerReader,
    type StampMarkers,
    type StampOutcome,
    type StampResult,
} from '../../src/application/ports/pdf.js'
import type { Clock, IdGenerator } from '../../src/application/ports/system.js'
import {
    isUnfinished,
    type BlockInclusion,
    type EvidenceDocument,
} from '../../src/domain/evidence.js'
import type { Sha256Hex } from '../../src/domain/hash.js'
import type {
    PdfSignatureState,
    VisualStampPolicy,
} from '../../src/domain/stamp-policy.js'

export class FixedClock implements Clock {
    constructor(private readonly instant: Date) {}

    now(): Date {
        return new Date(this.instant)
    }
}

/** A clock the test moves forward, for time-based rules such as the retry backoff. */
export class MutableClock implements Clock {
    constructor(private instant: Date) {}

    now(): Date {
        return new Date(this.instant)
    }

    advance(ms: number): void {
        this.instant = new Date(this.instant.getTime() + ms)
    }
}

export class SequentialIds implements IdGenerator {
    private counter = 0

    next(): string {
        this.counter += 1
        return `evidence-${this.counter}`
    }
}

export class InMemoryEvidenceRepository implements EvidenceRepository {
    /** Every saved snapshot, in order, to assert intermediate states. */
    readonly history: EvidenceDocument[] = []
    private readonly documents = new Map<string, EvidenceDocument>()

    async save(document: EvidenceDocument): Promise<void> {
        this.history.push(structuredClone(document))
        this.documents.set(document.id, structuredClone(document))
    }

    async findByHash(hash: Sha256Hex): Promise<EvidenceDocument | null> {
        for (const document of this.documents.values()) {
            if (document.original.hash === hash || document.stamped?.hash === hash) {
                return structuredClone(document)
            }
        }
        return null
    }

    async list(page: EvidencePageRequest): Promise<EvidencePage> {
        const sorted = [...this.documents.values()].sort(
            (a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id)
        )
        return {
            items: sorted.slice(page.offset, page.offset + page.limit).map((document) => structuredClone(document)),
            total: sorted.length,
        }
    }

    async findPublished(): Promise<EvidenceDocument[]> {
        return [...this.documents.values()]
            .filter((document) => document.original.publishedAt !== null || document.stamped?.publishedAt != null)
            .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id))
            .map((document) => structuredClone(document))
    }

    async findUnfinished(): Promise<EvidenceDocument[]> {
        return [...this.documents.values()]
            .filter(isUnfinished)
            .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
            .map((document) => structuredClone(document))
    }
}

export interface LedgerSubmission {
    hash: Sha256Hex
    parentHash: Sha256Hex | null
    nonce: number
    /** The transaction this one replaced (same nonce), or null for a fresh nonce. */
    replaced: string | null
}

/** What the node does with the next replacement (same-nonce resubmission). */
export const REPLACEMENT = {
    ACCEPTED: 'accepted',
    UNDERPRICED: 'underpriced',
    NONCE_USED: 'nonce-used',
} as const

export type Replacement = (typeof REPLACEMENT)[keyof typeof REPLACEMENT]

export const FAKE_ISSUER_DID = 'did:isbe:uc-dev:z1Fake'
export const FAKE_SIGNER = `0x${'a'.repeat(40)}`

export class FakeLedger implements EvidenceLedger {
    issuerDid: string | null = FAKE_ISSUER_DID
    issuerAccount: string | null = null
    readonly submissions: LedgerSubmission[] = []
    /** Outcomes consumed by successive awaitInclusion calls; defaults to INCLUDED. */
    readonly outcomes: InclusionOutcome[] = []
    submitError: Error | null = null
    /** Outcomes consumed by successive replacements; defaults to ACCEPTED. */
    readonly replacements: Replacement[] = []
    /** Mined when a replacement finds its nonce used: our own original made it meanwhile. */
    minedWhenNonceUsed: BlockInclusion | null = null
    private nextNonce = 0
    private readonly onChain = new Map<Sha256Hex, OwnRecord>()
    private readonly inFlight = new Map<string, Sha256Hex>()
    private blockNumber = 100n

    constructor(private readonly clock: Clock) {}

    /** An existing on-chain record of this entity; with parentHash it is a stamped copy. */
    seed(hash: Sha256Hex, inclusion: OwnRecord): void {
        this.onChain.set(hash, inclusion)
    }

    /** Hashes whose lookup throws, to simulate a failing RPC for one document. */
    readonly failingLookups = new Set<Sha256Hex>()

    async findOwnRegistration(hash: Sha256Hex): Promise<OwnRecord | null> {
        if (this.failingLookups.has(hash)) throw new Error('RPC error')
        return this.onChain.get(hash) ?? null
    }

    async submitRegistration(
        hash: Sha256Hex,
        parentHash: Sha256Hex | null,
        replacing: PreviousSubmission | null = null
    ): Promise<SubmittedTransaction> {
        if (this.submitError !== null) throw this.submitError
        if (replacing !== null) {
            const replacement = this.replacements.shift() ?? REPLACEMENT.ACCEPTED
            if (replacement === REPLACEMENT.UNDERPRICED) return replacing
            if (replacement === REPLACEMENT.NONCE_USED) {
                if (this.minedWhenNonceUsed !== null) this.onChain.set(hash, this.minedWhenNonceUsed)
                throw new NonceAlreadyUsedError(replacing.nonce)
            }
            // The replaced transaction can no longer be mined.
            this.inFlight.delete(replacing.transactionHash)
        }
        const nonce = replacing?.nonce ?? this.nextNonce++
        this.submissions.push({ hash, parentHash, nonce, replaced: replacing?.transactionHash ?? null })
        const transactionHash = `0x${this.submissions.length.toString(16).padStart(64, '0')}`
        this.inFlight.set(transactionHash, hash)
        return { transactionHash, nonce }
    }

    /** Error thrown by the next awaitInclusion call, to simulate losing the node after sending. */
    awaitError: Error | null = null

    async awaitInclusion(transactionHash: string): Promise<InclusionResult> {
        if (this.awaitError !== null) {
            const error = this.awaitError
            this.awaitError = null
            throw error
        }
        const outcome = this.outcomes.shift() ?? INCLUSION_OUTCOME.INCLUDED
        const hash = this.inFlight.get(transactionHash)
        if (outcome === INCLUSION_OUTCOME.INCLUDED && hash !== undefined) {
            this.blockNumber += 1n
            const inclusion: BlockInclusion = {
                transactionHash,
                blockNumber: this.blockNumber,
                registeredAt: this.clock.now(),
                signer: FAKE_SIGNER,
            }
            this.onChain.set(hash, inclusion)
            return { outcome, inclusion, reason: null }
        }
        const reason =
            outcome === INCLUSION_OUTCOME.REVERTED
                ? 'RelationshipNotActive'
                : 'Inclusion timed out'
        return { outcome, inclusion: null, reason }
    }
}

/**
 * The evidence registry as every identity sees it: records keyed by (hash, DID) or
 * (hash, account), DID records first then account records, each in registration order, paged
 * like the reader pages them. A second registration of the same pair is ignored, as the
 * contract does.
 */
export class FakeRegistryReader implements EvidenceRegistryReader {
    private readonly byHash = new Map<Sha256Hex, OnChainEvidence[]>()
    readonly pageCalls: Array<{ hash: Sha256Hex; pageIndex: number; pageLength: number }> = []
    failure: Error | null = null

    add(hash: Sha256Hex, record: Partial<OnChainEvidence> & ({ didBytes32: string } | { account: string })): void {
        const records = this.byHash.get(hash) ?? []
        const ownerKind = record.account === undefined || record.account === null ? OWNER_KIND.DID : OWNER_KIND.ACCOUNT
        const sameOwner = (existing: OnChainEvidence) =>
            existing.ownerKind === ownerKind && (ownerKind === OWNER_KIND.ACCOUNT ? existing.account === record.account : existing.didBytes32 === record.didBytes32)
        if (records.some(sameOwner)) return
        records.push({
            ownerKind,
            didBytes32: null,
            account: null,
            did: null,
            signer: FAKE_SIGNER,
            blockNumber: 100n + BigInt(records.length),
            registeredAt: new Date('2026-10-05T10:00:00Z'),
            parentHash: null,
            transactionHash: `0x${(records.length + 1).toString(16).padStart(64, 'f')}`,
            serviceDid: null,
            ...record,
        })
        // DID records come first, as the reader lists them.
        records.sort((a, b) => Number(a.ownerKind === OWNER_KIND.ACCOUNT) - Number(b.ownerKind === OWNER_KIND.ACCOUNT))
        this.byHash.set(hash, records)
    }

    async records(hash: Sha256Hex, pageIndex: number, pageLength: number): Promise<OnChainEvidencePage> {
        if (this.failure !== null) throw this.failure
        this.pageCalls.push({ hash, pageIndex, pageLength })
        const all = this.byHash.get(hash) ?? []
        return { total: all.length, records: all.slice(pageIndex * pageLength, pageIndex * pageLength + pageLength) }
    }

    async recordOf(hash: Sha256Hex, owner: RecordOwner): Promise<OnChainEvidence | null> {
        if (this.failure !== null) throw this.failure
        return (
            this.byHash
                .get(hash)
                ?.find((record) =>
                    owner.kind === OWNER_KIND.ACCOUNT
                        ? record.ownerKind === OWNER_KIND.ACCOUNT && record.account === owner.account
                        : record.ownerKind === OWNER_KIND.DID && record.didBytes32 === owner.didBytes32
                ) ?? null
        )
    }
}

/** Records by (hash, identity), whoever Stamp acts for now. */
export class FakeIssuerRecords implements IssuerRecordLookup {
    private readonly records = new Map<string, IssuerRecord>()
    failure: Error | null = null

    seed(hash: Sha256Hex, issuer: RecordedIssuer, record: IssuerRecord): void {
        this.records.set(keyOf(hash, issuer), record)
    }

    async findRegistrationOf(hash: Sha256Hex, issuer: RecordedIssuer): Promise<IssuerRecord | null> {
        if (this.failure !== null) throw this.failure
        return this.records.get(keyOf(hash, issuer)) ?? null
    }
}

function keyOf(hash: Sha256Hex, issuer: RecordedIssuer): string {
    return `${hash}|${issuer.issuerDid ?? ''}|${issuer.issuerAccount ?? ''}`
}

export class FakeStampMarkerReader implements StampMarkerReader {
    found: StampMarkers = { markers: [], earlierRevisions: [] }

    async read(): Promise<StampMarkers> {
        return this.found
    }
}

export class FakePdfInspector implements PdfInspector {
    constructor(public signatureState: PdfSignatureState) {}

    async inspect(): Promise<PdfInspection> {
        return { signatureState: this.signatureState }
    }
}

export interface StampCall {
    content: StampContent
    policy: VisualStampPolicy
}

/** Simulates an incremental update: original bytes untouched, stamp appended. */
export class FakePdfStamper implements PdfStamper {
    readonly calls: StampCall[] = []
    outcome: StampOutcome = STAMP_OUTCOME.LAST_PAGE

    async stamp(
        pdf: Uint8Array,
        content: StampContent,
        policy: VisualStampPolicy
    ): Promise<StampResult> {
        this.calls.push({ content, policy })
        if (this.outcome === STAMP_OUTCOME.NO_FREE_SPACE) {
            return { outcome: this.outcome, pdf: null }
        }
        const update = new TextEncoder().encode(
            `\n%ISBE evidence ${content.transactionHash}\n%%EOF\n`
        )
        const stamped = new Uint8Array(pdf.length + update.length)
        stamped.set(pdf)
        stamped.set(update, pdf.length)
        return { outcome: this.outcome, pdf: stamped }
    }
}

export class InMemoryDocumentStore implements DocumentStore {
    private readonly documents = new Map<string, Uint8Array>()

    async save(hash: Sha256Hex, pdf: Uint8Array): Promise<void> {
        this.documents.set(hash, new Uint8Array(pdf))
    }

    async load(hash: Sha256Hex): Promise<Uint8Array | null> {
        const pdf = this.documents.get(hash)
        return pdf === undefined ? null : new Uint8Array(pdf)
    }

    delete(hash: Sha256Hex): void {
        this.documents.delete(hash)
    }
}
