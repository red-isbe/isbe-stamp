import { isPubliclyDownloadable, type EvidenceDocument, type Registration } from '../domain/evidence.js'
import type { Sha256Hex } from '../domain/hash.js'
import type { DocumentStore } from './ports/document-store.js'
import { OWNER_KIND, ownerOf, type EvidenceRegistryReader, type OnChainEvidence } from './ports/evidence-registry-reader.js'
import type { EvidenceRepository } from './ports/evidence-repository.js'

export const DEFAULT_VERIFY_PAGE_LENGTH = 10

export interface VerifiedRecord extends OnChainEvidence {
    /** Attributed to the identity this instance acts for (its entity DID, or its account in role mode). */
    own: boolean
    /**
     * The parent record under the same identity, when this record has a parentHash: the
     * contract only accepts a parent that same DID or account registered
     * (ParentNotRegistered / ParentNotRegisteredByAccount).
     */
    parent: { hash: Sha256Hex; record: OnChainEvidence | null } | null
}

/** What this instance knows locally about the hash; never part of the on-chain evidence. */
export interface LocalCopy {
    documentId: string
    fileName: string
    kind: Registration['kind']
    status: Registration['status']
    /** The PDF with exactly this hash is still in Stamp's store. */
    availableLocally: boolean
    /** Offered on the public endpoint. Not being published never weakens the evidence. */
    published: boolean
    /** The other file of the same document: the stamped copy of an original, or its original. */
    related: { kind: Registration['kind']; hash: Sha256Hex; status: Registration['status'] } | null
}

export interface VerificationReport {
    hash: Sha256Hex
    /** Identities (entity DIDs and accounts) that registered this exact hash, across all pages. */
    total: number
    pageIndex: number
    pageLength: number
    records: VerifiedRecord[]
    local: LocalCopy | null
}

export interface VerifyEvidenceDependencies {
    /** Throws when Stamp has no ISBE access configured yet. */
    reader(): Promise<EvidenceRegistryReader>
    repository: EvidenceRepository
    documents: DocumentStore
    /** DID Stamp acts for (did:isbe text), to mark its own records; null if unknown or in role mode. */
    issuerDid(): string | null
    /** Account Stamp acts for in role mode, to mark its own records; null otherwise. */
    issuerAccount?(): string | null
}

/**
 * Verifies a hash against the evidence registry. Several entities may register the same
 * document (uniqueness is (hash, DID)), so every record is reported on its own, paged as
 * the contract pages them; never just the first one found.
 */
export class VerifyEvidence {
    constructor(private readonly deps: VerifyEvidenceDependencies) {}

    async execute(hash: Sha256Hex, pageIndex = 0, pageLength = DEFAULT_VERIFY_PAGE_LENGTH): Promise<VerificationReport> {
        const reader = await this.deps.reader()
        const issuerDid = this.deps.issuerDid()
        const issuerAccount = this.deps.issuerAccount?.() ?? null
        const [page, local] = await Promise.all([reader.records(hash, pageIndex, pageLength), this.localCopy(hash)])
        const records = await Promise.all(
            page.records.map(async (record): Promise<VerifiedRecord> => ({
                ...record,
                own: isOwn(record, issuerDid, issuerAccount),
                parent: record.parentHash === null ? null : { hash: record.parentHash, record: await reader.recordOf(record.parentHash, ownerOf(record)) },
            }))
        )
        return { hash, total: page.total, pageIndex, pageLength, records, local }
    }

    private async localCopy(hash: Sha256Hex): Promise<LocalCopy | null> {
        const document = await this.deps.repository.findByHash(hash)
        if (document === null) return null
        const registration = registrationWith(document, hash)
        if (registration === null) return null
        const other = registration.kind === 'original' ? document.stamped : document.original
        return {
            documentId: document.id,
            fileName: document.fileName,
            kind: registration.kind,
            status: registration.status,
            availableLocally: (await this.deps.documents.load(hash)) !== null,
            published: isPubliclyDownloadable(registration),
            related: other === null ? null : { kind: other.kind, hash: other.hash, status: other.status },
        }
    }
}

function registrationWith(document: EvidenceDocument, hash: Sha256Hex): Registration | null {
    if (document.original.hash === hash) return document.original
    if (document.stamped?.hash === hash) return document.stamped
    return null
}

/** Same kind and same identity: an account record is never an entity's, nor the reverse. */
function isOwn(record: OnChainEvidence, issuerDid: string | null, issuerAccount: string | null): boolean {
    if (record.ownerKind === OWNER_KIND.ACCOUNT) return issuerAccount !== null && record.account?.toLowerCase() === issuerAccount.toLowerCase()
    return issuerDid !== null && record.did === issuerDid
}
