import type { EvidenceDocument } from '../domain/evidence.js'
import type { Sha256Hex } from '../domain/hash.js'
import { decideStampPolicy, isVisualStampPolicy, type PdfSignatureState, type StampPolicy } from '../domain/stamp-policy.js'
import type { EvidenceLedger, OwnRecord } from './ports/evidence-ledger.js'
import type { EvidenceRegistryReader } from './ports/evidence-registry-reader.js'
import type { EvidenceRepository } from './ports/evidence-repository.js'
import type { PdfInspector, StampMarker, StampMarkerReader } from './ports/pdf.js'
import type { DocumentHasher } from './ports/system.js'

/** How much a stamp found in the PDF is backed by the chain. A stamp alone proves nothing. */
export const MARKER_BACKING = {
    /** The referenced hash is registered and the named transaction is its registration. */
    BACKED: 'backed',
    /** The referenced hash is registered, but not by the transaction the stamp names. */
    HASH_REGISTERED: 'hash-registered',
    /** Nothing registered under the referenced hash: copied, forged or from another network. */
    NOT_REGISTERED: 'not-registered',
    /** The stamp names no readable hash, or the registry could not be queried. */
    UNCHECKED: 'unchecked',
} as const

export type MarkerBacking = (typeof MARKER_BACKING)[keyof typeof MARKER_BACKING]

/** What Stamp will do with this file if the operator registers it now. */
export const REGISTRATION_PLAN = {
    /** Already in this instance's record: nothing is sent. */
    ALREADY_PROCESSED: 'already-processed',
    /**
     * Already on-chain for this entity: its record is reused and no transaction is sent for
     * it. A stamped copy may still be produced and registered, unless the hash is itself one.
     */
    ALREADY_REGISTERED: 'already-registered',
    /** The PDF has an ISBE stamp: the operator chooses before anything is sent. */
    NEEDS_DECISION: 'needs-decision',
    /** Original and stamped copy: two transactions. */
    REGISTER_AND_STAMP: 'register-and-stamp',
    /** Original only (certified PDF): one transaction. */
    REGISTER_ONLY: 'register-only',
} as const

export type RegistrationPlan = (typeof REGISTRATION_PLAN)[keyof typeof REGISTRATION_PLAN]

/** Earlier revisions looked up on-chain at most: each is one RPC call. */
const MAX_REVISIONS_CHECKED = 8

export interface CheckedMarker extends StampMarker {
    backing: MarkerBacking
}

export interface DocumentInspection {
    hash: Sha256Hex
    sizeBytes: number
    signatureState: PdfSignatureState
    stampPolicy: StampPolicy
    plan: RegistrationPlan
    local: { documentId: string; fileName: string; kind: 'original' | 'stamped'; createdAt: Date } | null
    /** This entity's record of the hash; undefined when it could not be checked (setup incomplete, node down). */
    own: OwnRecord | null | undefined
    /** Records of the hash from every entity; null when the registry could not be read. */
    entities: number | null
    priorStamp: {
        markers: CheckedMarker[]
        /** Earlier revisions of this file that are registered by some entity. */
        registeredRevisions: Array<{ hash: Sha256Hex; entities: number; stampedCopy: boolean }>
        /** A registered stamped copy is an earlier revision of this file: it was changed after stamping. */
        modifiedAfterStamp: boolean
    }
}

export interface InspectDocumentDependencies {
    hasher: DocumentHasher
    inspector: PdfInspector
    markers: StampMarkerReader
    repository: EvidenceRepository
    ledger: EvidenceLedger
    /** Throws when no ISBE access is configured. */
    reader(): Promise<EvidenceRegistryReader>
}

/**
 * Pre-check of a PDF before registering it (spec H10): exact SHA-256, this instance's record,
 * this entity's on-chain record, records by other entities and prior ISBE stamps checked
 * against the chain. Read-only: it never sends a transaction nor stores anything.
 */
export class InspectDocument {
    constructor(private readonly deps: InspectDocumentDependencies) {}

    async execute(pdf: Uint8Array): Promise<DocumentInspection> {
        const hash = this.deps.hasher.sha256(pdf)
        const [{ signatureState }, found, local] = await Promise.all([
            this.deps.inspector.inspect(pdf),
            this.deps.markers.read(pdf),
            this.deps.repository.findByHash(hash),
        ])
        const stampPolicy = decideStampPolicy(signatureState)
        const reader = await this.deps.reader().catch(() => null)
        const own = await this.deps.ledger.findOwnRegistration(hash).catch(() => undefined)
        const entities = reader === null ? null : await reader.records(hash, 0, 1).then((page) => page.total, () => null)

        const markers = await Promise.all(found.markers.map((marker) => this.check(marker, reader)))
        const registeredRevisions: DocumentInspection['priorStamp']['registeredRevisions'] = []
        if (reader !== null) {
            for (const revision of found.earlierRevisions.slice(-MAX_REVISIONS_CHECKED)) {
                const page = await reader.records(revision, 0, 1).catch(() => null)
                if (page === null || page.total === 0) continue
                registeredRevisions.push({ hash: revision, entities: page.total, stampedCopy: page.records.some((record) => record.parentHash !== null) })
            }
        }
        return {
            hash,
            sizeBytes: pdf.length,
            signatureState,
            stampPolicy,
            plan: planFor(local, own, markers, stampPolicy),
            local: local === null ? null : localView(local, hash),
            own,
            entities,
            priorStamp: {
                markers,
                registeredRevisions,
                modifiedAfterStamp: entities === 0 && registeredRevisions.some((revision) => revision.stampedCopy),
            },
        }
    }

    private async check(marker: StampMarker, reader: EvidenceRegistryReader | null): Promise<CheckedMarker> {
        if (reader === null || marker.referencedHash === null) return { ...marker, backing: MARKER_BACKING.UNCHECKED }
        try {
            const page = await reader.records(marker.referencedHash, 0, 50)
            if (page.total === 0) return { ...marker, backing: MARKER_BACKING.NOT_REGISTERED }
            const backed = marker.transactionHash !== null && page.records.some((record) => record.transactionHash?.toLowerCase() === marker.transactionHash)
            return { ...marker, backing: backed ? MARKER_BACKING.BACKED : MARKER_BACKING.HASH_REGISTERED }
        } catch {
            return { ...marker, backing: MARKER_BACKING.UNCHECKED }
        }
    }
}

function planFor(local: EvidenceDocument | null, own: OwnRecord | null | undefined, markers: CheckedMarker[], policy: StampPolicy): RegistrationPlan {
    if (local !== null) return REGISTRATION_PLAN.ALREADY_PROCESSED
    if (own !== null && own !== undefined) return REGISTRATION_PLAN.ALREADY_REGISTERED
    if (!isVisualStampPolicy(policy)) return REGISTRATION_PLAN.REGISTER_ONLY
    if (markers.length > 0) return REGISTRATION_PLAN.NEEDS_DECISION
    return REGISTRATION_PLAN.REGISTER_AND_STAMP
}

function localView(document: EvidenceDocument, hash: Sha256Hex): NonNullable<DocumentInspection['local']> {
    return {
        documentId: document.id,
        fileName: document.fileName,
        kind: document.original.hash === hash ? 'original' : 'stamped',
        createdAt: document.createdAt,
    }
}
