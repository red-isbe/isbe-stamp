import { Transaction, getAddress, toBeHex } from 'ethers'
import { z } from 'zod'

const HEX = /^0x[0-9a-fA-F]*$/
const hex = z.string().regex(HEX)

/**
 * An unsigned legacy transaction as the ISBE APIs hand it out and `did-gen sign-tx`
 * signs it: every number in hex, `from` naming the account that must sign it.
 */
export const unsignedTransactionSchema = z.object({
    from: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
    to: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
    data: hex,
    value: hex,
    gasLimit: hex,
    gasPrice: hex,
    chainId: hex,
    nonce: hex,
})

export type UnsignedTransaction = z.infer<typeof unsignedTransactionSchema>

export class SignedTransactionError extends Error {
    constructor(reason: string) {
        super(reason)
        this.name = 'SignedTransactionError'
    }
}

export interface VerifiedTransaction {
    /** Normalized signed raw transaction, 0x-prefixed. */
    raw: string
    hash: string
}

/**
 * Checks that a signed transaction pasted by a person is exactly the one Stamp
 * prepared, signed by the account it was prepared for: nothing in it was changed, and it
 * is not some other transaction of that account.
 */
export function verifySignedTransaction(signed: string, expected: UnsignedTransaction): VerifiedTransaction {
    const compact = signed.replace(/\s/g, '')
    const raw = compact.startsWith('0x') ? compact : `0x${compact}`
    if (!/^0x[0-9a-fA-F]+$/.test(raw)) throw new SignedTransactionError('No es una transacción firmada en hexadecimal')
    let transaction: Transaction
    try {
        transaction = Transaction.from(raw)
    } catch {
        throw new SignedTransactionError('No es una transacción firmada en hexadecimal')
    }
    if (transaction.from === null || transaction.hash === null) throw new SignedTransactionError('La transacción no está firmada')
    if (getAddress(transaction.from) !== getAddress(expected.from)) {
        throw new SignedTransactionError(`Está firmada por ${transaction.from}, no por ${getAddress(expected.from)}`)
    }
    const differences = [
        ['to', transaction.to === null ? null : getAddress(transaction.to), getAddress(expected.to)],
        ['data', transaction.data.toLowerCase(), expected.data.toLowerCase()],
        ['value', transaction.value, BigInt(expected.value)],
        ['nonce', BigInt(transaction.nonce), BigInt(expected.nonce)],
        ['chainId', transaction.chainId, BigInt(expected.chainId)],
        ['gasLimit', transaction.gasLimit, BigInt(expected.gasLimit)],
        ['gasPrice', transaction.gasPrice, BigInt(expected.gasPrice)],
    ]
        .filter(([, actual, wanted]) => actual !== wanted)
        .map(([field]) => field)
    if (differences.length > 0) {
        throw new SignedTransactionError(`No es la transacción preparada: cambian ${differences.join(', ')}`)
    }
    return { raw, hash: transaction.hash }
}

/** A plain native-token transfer, in the form `did-gen sign-tx` signs. */
export function transferTransaction(options: {
    from: string
    to: string
    valueWei: bigint
    gasPrice: bigint
    chainId: number
    nonce: number
}): UnsignedTransaction {
    return {
        from: getAddress(options.from),
        to: getAddress(options.to),
        data: '0x',
        value: toBeHex(options.valueWei),
        gasLimit: toBeHex(21_000),
        gasPrice: toBeHex(options.gasPrice),
        chainId: toBeHex(options.chainId),
        nonce: toBeHex(options.nonce),
    }
}
