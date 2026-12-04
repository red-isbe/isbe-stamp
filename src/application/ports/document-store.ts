import type { Sha256Hex } from '../../domain/hash.js'

/**
 * PDFs kept by Stamp inside the client infrastructure (the /data volume), keyed by
 * their own hash. Needed to finish a stamp after a pending original is confirmed
 * and to publish documents on request. Nothing here ever leaves the client.
 */
export interface DocumentStore {
    save(hash: Sha256Hex, pdf: Uint8Array): Promise<void>
    load(hash: Sha256Hex): Promise<Uint8Array | null>
}
