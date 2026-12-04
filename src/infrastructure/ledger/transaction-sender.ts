import { isError, type ContractTransactionResponse, type Overrides, type Signer, type TransactionResponse } from 'ethers'
import {
    NonceAlreadyUsedError,
    type PreviousSubmission,
    type SubmittedTransaction,
} from '../../application/ports/evidence-ledger.js'
import { describeRevert } from './describe-revert.js'

/** Sends the contract call with the given overrides (nonce and, when replacing, fees). */
export type SendTransaction = (overrides: Overrides) => Promise<ContractTransactionResponse>

/** Nodes require a minimum bump to accept a replacement (Besu: 10%); 12.5% clears it. */
function bump(value: bigint): bigint {
    return value + value / 8n + 1n
}

function max(a: bigint, b: bigint | null): bigint {
    return b !== null && b > a ? b : a
}

/** Fees for a replacement: above the stuck transaction's, and never below current ones. */
async function replacementFees(signer: Signer, previous: TransactionResponse): Promise<Overrides> {
    const current = await signer.provider?.getFeeData()
    if (previous.maxFeePerGas !== null) {
        return {
            maxFeePerGas: max(bump(previous.maxFeePerGas), current?.maxFeePerGas ?? null),
            maxPriorityFeePerGas: max(bump(previous.maxPriorityFeePerGas ?? 0n), current?.maxPriorityFeePerGas ?? null),
        }
    }
    return { gasPrice: max(bump(previous.gasPrice), current?.gasPrice ?? null) }
}

function isReplacementUnderpriced(error: unknown): boolean {
    return isError(error, 'REPLACEMENT_UNDERPRICED') || /underpriced/i.test(String((error as Error)?.message))
}

function isNonceTooLow(error: unknown): boolean {
    return isError(error, 'NONCE_EXPIRED') || /nonce too low|NONCE_TOO_LOW/i.test(String((error as Error)?.message))
}

/**
 * Sends a registration with an explicit nonce per key (spec: sequential nonce per key).
 * Callers serialize submissions, so the node's pending count is the next free nonce.
 * A resubmission reuses the previous nonce, so a registration never has two transactions
 * that could both be mined.
 */
export async function sendWithNonce(
    signer: Signer,
    send: SendTransaction,
    replacing: PreviousSubmission | null
): Promise<SubmittedTransaction> {
    const provider = signer.provider
    if (provider === null) throw new Error('Signer has no provider')

    if (replacing === null) {
        const nonce = await provider.getTransactionCount(await signer.getAddress(), 'pending')
        try {
            return { transactionHash: (await send({ nonce })).hash, nonce }
        } catch (error) {
            throw new Error(describeRevert(error))
        }
    }

    // Unknown to the node (dropped from its pool): the same nonce with current fees fills the gap.
    const previous = await provider.getTransaction(replacing.transactionHash)
    const fees = previous === null ? {} : await replacementFees(signer, previous)
    try {
        const response = await send({ ...fees, nonce: replacing.nonce })
        return { transactionHash: response.hash, nonce: replacing.nonce }
    } catch (error) {
        if (isReplacementUnderpriced(error)) return replacing
        if (isNonceTooLow(error)) throw new NonceAlreadyUsedError(replacing.nonce)
        throw new Error(describeRevert(error))
    }
}
