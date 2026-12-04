import { describe, expect, it } from 'vitest'
import { TypedDataEncoder, Wallet, id, verifyTypedData, type BaseWallet } from 'ethers'
import {
    KeyBindingContextError,
    SERVICE_KEY_BINDING_TYPES,
    signKeyBindingProof,
    type KeyBindingProofContext,
} from '../../../src/infrastructure/identity/key-binding-proof.js'

const NOW_MS = Date.UTC(2026, 9, 29, 12)
const DEADLINE = String(NOW_MS / 1000 + 3600)

/** A context with the exact shape POST …/registerServiceDid/proof-context returns. */
function contextFor(wallet: BaseWallet, overrides: { message?: object; domain?: object; [key: string]: unknown } = {}): KeyBindingProofContext {
    const domain = {
        name: 'ISBE DID Key Binding',
        version: '1',
        chainId: '11073',
        verifyingContract: '0x00000000000000000000000000000000000015Be',
        salt: id('uc-pre'),
        ...overrides.domain,
    }
    const message = {
        operation: 5,
        controllerDid: '0x00a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1000000000000000000000000',
        serviceDid: '0x994570107238020aa3b987eceac4e16b7659a7b880dc909cf13a29dd7e556ad5',
        ellipticType: 1,
        keyFormat: 1,
        publicKey: `0x${wallet.signingKey.publicKey.slice(4)}`,
        labelHash: id('isbe-stamp'),
        expiresAt: '0',
        nonce: '0',
        deadline: DEADLINE,
        ...overrides.message,
    }
    return {
        operation: 'REGISTER_SERVICE_DID',
        types: SERVICE_KEY_BINDING_TYPES,
        primaryType: 'ServiceKeyBinding',
        digest: TypedDataEncoder.hash(domain, SERVICE_KEY_BINDING_TYPES, message),
        expectedSigner: wallet.address,
        ...overrides,
        domain,
        message,
    } as KeyBindingProofContext
}

describe('signKeyBindingProof', () => {
    const wallet = Wallet.createRandom()

    it('GIVEN a proof context for the Stamp key WHEN signing THEN returns a keyProof the key recovers from', async () => {
        const context = contextFor(wallet)

        const proof = await signKeyBindingProof(context, wallet, NOW_MS)

        expect(proof).toEqual({ nonce: '0', deadline: DEADLINE, signature: expect.stringMatching(/^0x[0-9a-f]{130}$/) })
        expect(verifyTypedData(context.domain, SERVICE_KEY_BINDING_TYPES, context.message, proof.signature)).toBe(wallet.address)
    })

    it('GIVEN a key rotation to the Stamp key WHEN signing THEN signs it too', async () => {
        const context = contextFor(wallet, { operation: 'ROTATE_SERVICE_SIGNING_KEY', message: { operation: 6, labelHash: `0x${'0'.repeat(64)}` } })

        await expect(signKeyBindingProof(context, wallet, NOW_MS)).resolves.toMatchObject({ nonce: '0' })
    })

    it.each([
        ['a digest that does not match its fields', (context: KeyBindingProofContext) => ({ ...context, digest: id('other') }), /digest/],
        ['another registry', (context: KeyBindingProofContext) => ({ ...context, domain: { ...context.domain, verifyingContract: Wallet.createRandom().address } }), /not the ISBE Service DID Registry/],
        ['another signer', (context: KeyBindingProofContext) => ({ ...context, expectedSigner: Wallet.createRandom().address }), /this instance's key is/],
        ['another key in the message', (context: KeyBindingProofContext) => ({ ...context, message: { ...context.message, publicKey: `0x${Wallet.createRandom().signingKey.publicKey.slice(4)}` } }), /not this instance's key/],
        ['an operation that does not match the message', (context: KeyBindingProofContext) => ({ ...context, operation: 'ROTATE_SERVICE_SIGNING_KEY' }), /does not match the message/],
        ['an unknown operation', (context: KeyBindingProofContext) => ({ ...context, operation: 'DEACTIVATE' }), /unknown operation/],
        ['other types', (context: KeyBindingProofContext) => ({ ...context, types: { ServiceKeyBinding: [{ name: 'operation', type: 'uint8' }] } }), /not a ServiceKeyBinding/],
        ['a past deadline', (context: KeyBindingProofContext) => ({ ...context, message: { ...context.message, deadline: String(NOW_MS / 1000) } }), /deadline has passed/],
    ])('GIVEN %s WHEN signing THEN refuses', async (_, alter, reason) => {
        const signing = signKeyBindingProof(alter(contextFor(wallet)), wallet, NOW_MS)

        await expect(signing).rejects.toThrow(KeyBindingContextError)
        await expect(signing).rejects.toThrow(reason)
    })
})
