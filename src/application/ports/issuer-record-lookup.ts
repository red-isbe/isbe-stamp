import type { Sha256Hex } from '../../domain/hash.js'

/** The identity a local record names: an entity DID (did:isbe text) or an account, never both. */
export interface RecordedIssuer {
    issuerDid: string | null
    issuerAccount: string | null
}

/** A registration of a hash by one identity, as the evidence registry stores it. */
export interface IssuerRecord {
    /** Null when the node does not serve the event that names it. */
    transactionHash: string | null
    blockNumber: bigint
    registeredAt: Date
    signer: string
}

/**
 * Looks up a hash under the identity a local record names, whoever Stamp acts for now.
 * Lets a registration sent before a change of mode or key be confirmed for the identity it
 * was sent as, instead of failing it while the chain records it.
 */
export interface IssuerRecordLookup {
    findRegistrationOf(hash: Sha256Hex, issuer: RecordedIssuer): Promise<IssuerRecord | null>
}
