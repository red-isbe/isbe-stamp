import { describe, expect, it, vi } from 'vitest'
import { makeError, type ContractTransactionResponse, type Overrides, type Signer } from 'ethers'
import { NonceAlreadyUsedError } from '../../../src/application/ports/evidence-ledger.js'
import { sendWithNonce } from '../../../src/infrastructure/ledger/transaction-sender.js'

const GWEI = 1_000_000_000n
const PREVIOUS = { transactionHash: '0xprevious', nonce: 7 }

interface NodeState {
    pendingCount?: number
    previous?: { maxFeePerGas: bigint | null; maxPriorityFeePerGas: bigint | null; gasPrice: bigint } | null
    fees?: { maxFeePerGas: bigint | null; maxPriorityFeePerGas: bigint | null; gasPrice: bigint | null }
}

function node(state: NodeState = {}) {
    const provider = {
        getTransactionCount: vi.fn(async () => state.pendingCount ?? 3),
        getTransaction: vi.fn(async () => state.previous ?? null),
        getFeeData: vi.fn(async () => state.fees ?? { maxFeePerGas: null, maxPriorityFeePerGas: null, gasPrice: null }),
    }
    const signer = { provider, getAddress: async () => '0xstamp' } as unknown as Signer
    return { signer, provider }
}

function sender(result: { hash: string } | Error = { hash: '0xnew' }) {
    return vi.fn(async (_overrides: Overrides) => {
        if (result instanceof Error) throw result
        return result as ContractTransactionResponse
    })
}

describe('sendWithNonce', () => {
    it('GIVEN a first submission WHEN sending THEN uses the next pending nonce of the key explicitly', async () => {
        const { signer, provider } = node({ pendingCount: 12 })
        const send = sender()

        const submitted = await sendWithNonce(signer, send, null)

        expect(provider.getTransactionCount).toHaveBeenCalledWith('0xstamp', 'pending')
        expect(send).toHaveBeenCalledWith({ nonce: 12 })
        expect(submitted).toEqual({ transactionHash: '0xnew', nonce: 12 })
    })

    it('GIVEN a stuck EIP-1559 transaction WHEN replacing THEN reuses its nonce and raises both fees above the bump', async () => {
        const { signer } = node({ previous: { maxFeePerGas: 8n * GWEI, maxPriorityFeePerGas: 2n * GWEI, gasPrice: 0n } })
        const send = sender()

        const submitted = await sendWithNonce(signer, send, PREVIOUS)

        const overrides = send.mock.calls[0]![0]
        expect(overrides.nonce).toBe(7)
        expect(overrides.maxFeePerGas).toBeGreaterThanOrEqual((8n * GWEI * 1125n) / 1000n)
        expect(overrides.maxPriorityFeePerGas).toBeGreaterThanOrEqual((2n * GWEI * 1125n) / 1000n)
        expect(submitted).toEqual({ transactionHash: '0xnew', nonce: 7 })
    })

    it('GIVEN current fees above the bumped ones WHEN replacing THEN never goes below the current fees', async () => {
        const { signer } = node({
            previous: { maxFeePerGas: 1n * GWEI, maxPriorityFeePerGas: 1n * GWEI, gasPrice: 0n },
            fees: { maxFeePerGas: 50n * GWEI, maxPriorityFeePerGas: 3n * GWEI, gasPrice: null },
        })
        const send = sender()

        await sendWithNonce(signer, send, PREVIOUS)

        expect(send.mock.calls[0]![0]).toMatchObject({ maxFeePerGas: 50n * GWEI, maxPriorityFeePerGas: 3n * GWEI })
    })

    it('GIVEN a stuck legacy transaction WHEN replacing THEN raises its gas price', async () => {
        const { signer } = node({ previous: { maxFeePerGas: null, maxPriorityFeePerGas: null, gasPrice: 4n * GWEI } })
        const send = sender()

        await sendWithNonce(signer, send, PREVIOUS)

        const overrides = send.mock.calls[0]![0]
        expect(overrides).not.toHaveProperty('maxFeePerGas')
        expect(overrides.gasPrice).toBeGreaterThanOrEqual((4n * GWEI * 1125n) / 1000n)
    })

    it('GIVEN a transaction the node dropped WHEN replacing THEN sends the same nonce with current fees to fill the gap', async () => {
        const { signer } = node({ previous: null })
        const send = sender()

        await sendWithNonce(signer, send, PREVIOUS)

        expect(send).toHaveBeenCalledWith({ nonce: 7 })
    })

    it.each([
        ['ethers code', makeError('replacement fee too low', 'REPLACEMENT_UNDERPRICED', { transaction: {} as never })],
        ['Besu message', new Error('Replacement transaction underpriced')],
    ])('GIVEN the node refuses the replacement as underpriced (%s) WHEN replacing THEN the previous transaction stays in flight', async (_, error) => {
        const { signer } = node({ previous: null })

        await expect(sendWithNonce(signer, sender(error), PREVIOUS)).resolves.toEqual(PREVIOUS)
    })

    it.each([
        ['ethers code', makeError('nonce has already been used', 'NONCE_EXPIRED', { transaction: {} as never })],
        ['Besu message', new Error('Nonce too low')],
    ])('GIVEN the nonce was already used (%s) WHEN replacing THEN reports it so the caller checks the chain', async (_, error) => {
        const { signer } = node({ previous: null })

        await expect(sendWithNonce(signer, sender(error), PREVIOUS)).rejects.toBeInstanceOf(NonceAlreadyUsedError)
    })

    it('GIVEN any other node error WHEN sending THEN reports it as a plain error', async () => {
        const { signer } = node()

        await expect(sendWithNonce(signer, sender(new Error('connection refused')), null)).rejects.toThrow('connection refused')
        await expect(sendWithNonce(signer, sender(new Error('connection refused')), PREVIOUS)).rejects.not.toBeInstanceOf(
            NonceAlreadyUsedError
        )
    })
})
