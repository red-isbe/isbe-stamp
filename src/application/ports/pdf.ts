import type { Sha256Hex } from '../../domain/hash.js'
import type {
    PdfSignatureState,
    VisualStampPolicy,
} from '../../domain/stamp-policy.js'

export interface PdfInspection {
    signatureState: PdfSignatureState
}

export interface PdfInspector {
    inspect(pdf: Uint8Array): Promise<PdfInspection>
}

/**
 * Trace of an ISBE evidence stamp found in a PDF. It is only what the file claims: a stamp
 * annotation can be copied or forged, so it proves nothing until checked against the chain.
 */
export interface StampMarker {
    /** 1-based page that carries the stamp annotation. */
    page: number
    /** Transaction the stamp names (its /NM), or null if unreadable. */
    transactionHash: string | null
    /** Verification URL written in the stamp's alternative text, or null. */
    verificationUrl: string | null
    /** Hash the verification URL points to (the original's), or null. */
    referencedHash: Sha256Hex | null
}

export interface StampMarkers {
    markers: StampMarker[]
    /**
     * SHA-256 of every earlier revision of the file (each prefix ending in %%EOF before the
     * last one). If one of them is registered, the file was changed after that registration.
     */
    earlierRevisions: Sha256Hex[]
}

/** Detection only: what to do with a prior stamp is the use case's policy. */
export interface StampMarkerReader {
    read(pdf: Uint8Array): Promise<StampMarkers>
}

export interface StampContent {
    /** Self-contained verification URL encoded in the QR (no shortener). */
    verificationUrl: string
    transactionHash: string
    registeredAt: Date
}

export const STAMP_OUTCOME = {
    /** Placed in free space of the last page. */
    LAST_PAGE: 'last-page',
    /** No free space: a final page was appended for the stamp (spec «página final»). */
    APPENDED_PAGE: 'appended-page',
    /** No free space and appending a page would break the DocMDP certification. */
    NO_FREE_SPACE: 'no-free-space',
} as const

export type StampOutcome = (typeof STAMP_OUTCOME)[keyof typeof STAMP_OUTCOME]

export interface StampResult {
    outcome: StampOutcome
    /** Stamped PDF; null when outcome is NO_FREE_SPACE. */
    pdf: Uint8Array | null
}

export interface PdfStamper {
    /**
     * Appends the visual stamp as an incremental update: the original bytes, and
     * therefore any existing signature, must be preserved byte for byte. The stamp
     * must never cover existing content.
     */
    stamp(
        pdf: Uint8Array,
        content: StampContent,
        policy: VisualStampPolicy
    ): Promise<StampResult>
}
