import type { EvidenceDocument } from '../../domain/evidence.js'
import type { Sha256Hex } from '../../domain/hash.js'

export interface EvidencePageRequest {
    limit: number
    offset: number
}

export interface EvidencePage {
    /** Newest first. */
    items: EvidenceDocument[]
    total: number
}

/** Local record kept inside the client infrastructure. ISBE never receives it. */
export interface EvidenceRepository {
    save(document: EvidenceDocument): Promise<void>
    /** Looks up by original or stamped hash. */
    findByHash(hash: Sha256Hex): Promise<EvidenceDocument | null>
    /**
     * Documents with a registration whose outcome is still unknown (draft or pending),
     * oldest first. Input of the pending retry job.
     */
    findUnfinished(): Promise<EvidenceDocument[]>
    /** Page of the local record for the operator UI, newest first. */
    list(page: EvidencePageRequest): Promise<EvidencePage>
    /** Documents with at least one file published on the public endpoint, newest first. */
    findPublished(): Promise<EvidenceDocument[]>
}
