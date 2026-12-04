import type { Sha256Hex } from '../../domain/hash.js'

/**
 * Who a record belongs to on-chain. The contract keeps both kinds in separate mappings:
 * - DID: an entity DID, registered through one of its Service DIDs.
 * - ACCOUNT: an account holding HASH_TIMESTAMP_ROLE, registered without any DID.
 * An account record is never an organisation's: it has no DID to show.
 */
export const OWNER_KIND = {
    DID: 'did',
    ACCOUNT: 'account',
} as const

export type OwnerKind = (typeof OWNER_KIND)[keyof typeof OWNER_KIND]

/** The identity a record is keyed by, as the contract keys it. */
export type RecordOwner = { kind: typeof OWNER_KIND.DID; didBytes32: string } | { kind: typeof OWNER_KIND.ACCOUNT; account: string }

/** One identity's record of a hash, as the evidence registry stores it. */
export interface OnChainEvidence {
    ownerKind: OwnerKind
    /** Entity DID the record is attributed to, in its on-chain bytes32 form; null for an account. */
    didBytes32: string | null
    /** The same DID as did:isbe text, or null when its DID document cannot tell (always null for an account). */
    did: string | null
    /** Account the record is attributed to (checksummed); null for a DID record. */
    account: string | null
    /** Address that registered it: a Service DID key, or the account itself. */
    signer: string
    blockNumber: bigint
    /** Block timestamp: the evidence date. */
    registeredAt: Date
    /** Hash this record derives from (stamped from original), or null. */
    parentHash: Sha256Hex | null
    /**
     * Registering transaction, recovered from its event (EvidenceRegistered or
     * EvidenceRegisteredByAccount). Null when the node does not serve that log (e.g.
     * eth_getLogs filtered by the RPC gateway).
     */
    transactionHash: string | null
    /** Service DID (bytes32) the event names, or null with the transaction; always null for an account. */
    serviceDid: string | null
}

export interface OnChainEvidencePage {
    /** Identities (DIDs and accounts) that registered the hash, all pages together. */
    total: number
    records: OnChainEvidence[]
}

/** The key a record is stored under, to look its parent up under the same identity. */
export function ownerOf(record: OnChainEvidence): RecordOwner {
    if (record.ownerKind === OWNER_KIND.ACCOUNT) return { kind: OWNER_KIND.ACCOUNT, account: record.account ?? '' }
    return { kind: OWNER_KIND.DID, didBytes32: record.didBytes32 ?? '' }
}

/**
 * Read-only view of the evidence registry: every identity's records, not only this
 * instance's. Needs no key, so it works before the setup is complete.
 */
export interface EvidenceRegistryReader {
    /**
     * Records of `hash` from any identity, paged as one list: the DID records in
     * registration order (getEvidenceRecords), then the account records (getAccountEvidenceRecords).
     */
    records(hash: Sha256Hex, pageIndex: number, pageLength: number): Promise<OnChainEvidencePage>
    /** The record of `hash` by one identity (getEvidenceRecord / getEvidenceRecordByAccount), or null. */
    recordOf(hash: Sha256Hex, owner: RecordOwner): Promise<OnChainEvidence | null>
}
