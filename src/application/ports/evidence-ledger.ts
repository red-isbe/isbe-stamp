import type { BlockInclusion } from '../../domain/evidence.js'
import type { Sha256Hex } from '../../domain/hash.js'

/**
 * This entity's on-chain record of a hash: where it was included, plus the parentHash the
 * contract stored with it (null for an original, the original's hash for a stamped copy).
 */
export interface OwnRecord extends BlockInclusion {
    parentHash?: Sha256Hex | null
}

export const INCLUSION_OUTCOME = {
    INCLUDED: 'included',
    REVERTED: 'reverted',
    TIMED_OUT: 'timed-out',
} as const

export type InclusionOutcome =
    (typeof INCLUSION_OUTCOME)[keyof typeof INCLUSION_OUTCOME]

export interface InclusionResult {
    outcome: InclusionOutcome
    /** Set when outcome is INCLUDED. */
    inclusion: BlockInclusion | null
    /** Decoded revert reason or timeout description. */
    reason: string | null
}

export interface SubmittedTransaction {
    transactionHash: string
    /** Nonce of the signing key the transaction was sent with. */
    nonce: number
}

/** A transaction already sent for a registration, which a resubmission replaces. */
export type PreviousSubmission = SubmittedTransaction

/**
 * The nonce of the previous submission was consumed by another transaction, so it can no
 * longer be replaced. The caller checks the chain before sending with a fresh nonce.
 */
export class NonceAlreadyUsedError extends Error {
    constructor(readonly nonce: number) {
        super(`Nonce ${nonce} already used by another transaction`)
        this.name = 'NonceAlreadyUsedError'
    }
}

/**
 * On-chain evidence registry as seen by this instance.
 *
 * The adapter owns everything chain-specific: which key signs, how the issuer is
 * identified and which contract is called. It must also serialize submissions per key
 * (sequential nonce).
 */
export interface EvidenceLedger {
    /**
     * DID every registration is attributed to (did:isbe:...), when Stamp registers through a
     * Service DID of the entity; null otherwise, and when no ledger is configured.
     */
    readonly issuerDid: string | null

    /**
     * Account (0x address, checksummed) every registration is attributed to, when Stamp
     * registers with HASH_TIMESTAMP_ROLE and no DID; null otherwise. At most one of
     * issuerDid and issuerAccount is set: an account is never reported as a DID.
     */
    readonly issuerAccount: string | null

    /**
     * Existing registration of `hash` by this instance's issuer, including the original
     * transaction resolved from the contract event; null if not registered.
     */
    findOwnRegistration(hash: Sha256Hex): Promise<OwnRecord | null>

    /**
     * Sends the registration with an explicit nonce. With `replacing`, it reuses that nonce
     * with higher fees, so the new transaction replaces the previous one instead of adding a
     * second one. If the node will not take the replacement, `replacing` is returned: the
     * previous transaction is still the one in flight. Throws NonceAlreadyUsedError when
     * that nonce was consumed by another transaction.
     */
    submitRegistration(
        hash: Sha256Hex,
        parentHash: Sha256Hex | null,
        replacing?: PreviousSubmission | null
    ): Promise<SubmittedTransaction>

    awaitInclusion(
        transactionHash: string,
        timeoutMs: number
    ): Promise<InclusionResult>
}
