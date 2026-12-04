import { describe, expect, it } from 'vitest'
import { Transaction, Wallet, type BaseWallet } from 'ethers'
import { SignedTransactionError, transferTransaction, verifySignedTransaction, type UnsignedTransaction } from '../../../src/infrastructure/setup/external-transaction.js'

const controller = Wallet.createRandom()
const stamp = Wallet.createRandom()
const prepared: UnsignedTransaction = {
    from: controller.address,
    to: '0x00000000000000000000000000000000000015BE',
    data: '0x36321ea1',
    value: '0x0',
    gasLimit: '0x06bcce',
    gasPrice: '0x03e8',
    chainId: '0x2b41',
    nonce: '0x03',
}

/** Signs as did-gen sign-tx does: the prepared fields as they are, legacy gas price. */
async function sign(wallet: BaseWallet, transaction: UnsignedTransaction): Promise<string> {
    const { from: _, nonce, ...fields } = transaction
    return wallet.signTransaction({ ...fields, nonce: Number(BigInt(nonce)), type: 1 })
}

describe('verifySignedTransaction', () => {
    it('GIVEN the prepared transaction signed by its account WHEN verifying THEN returns it with its hash', async () => {
        const signed = await sign(controller, prepared)

        expect(verifySignedTransaction(`  ${signed.slice(2)}\n`, prepared)).toEqual({ raw: signed, hash: Transaction.from(signed).hash })
    })

    it('GIVEN another account signed it WHEN verifying THEN refuses naming both', async () => {
        const stranger = Wallet.createRandom()

        expect(() => verifySignedTransaction('0x', prepared)).toThrow(SignedTransactionError)
        await expect(sign(stranger, { ...prepared, from: stranger.address }).then((signed) => verifySignedTransaction(signed, prepared))).rejects.toThrow(
            `Está firmada por ${stranger.address}, no por ${controller.address}`
        )
    })

    it.each([
        ['data', { data: '0x36321ea2' }],
        ['gasPrice', { gasPrice: '0x07d0' }],
        ['nonce', { nonce: '0x04' }],
        ['to', { to: '0x6fE001890041699EAcfea41DB10b72061ec39Aa9' }],
    ])('GIVEN %s changed before signing WHEN verifying THEN refuses it', async (field, change) => {
        const signed = await sign(controller, { ...prepared, ...change })

        expect(() => verifySignedTransaction(signed, prepared)).toThrow(`cambian ${field}`)
    })

    it('GIVEN text that is not a transaction WHEN verifying THEN refuses it', () => {
        expect(() => verifySignedTransaction('Signed by 0x93fE…', prepared)).toThrow('No es una transacción firmada en hexadecimal')
    })
})

describe('transferTransaction', () => {
    it('GIVEN an amount WHEN preparing a transfer THEN is a plain 21000-gas transfer in did-gen form', () => {
        expect(transferTransaction({ from: controller.address.toLowerCase(), to: stamp.address.toLowerCase(), valueWei: 10n ** 16n, gasPrice: 1000n, chainId: 11073, nonce: 1 })).toEqual({
            from: controller.address,
            to: stamp.address,
            data: '0x',
            value: '0x2386f26fc10000',
            gasLimit: '0x5208',
            gasPrice: '0x03e8',
            chainId: '0x2b41',
            nonce: '0x01',
        })
    })
})
