import { TypedDataEncoder, getAddress, type BaseWallet } from 'ethers'
import { DID_REGISTRY_ADDRESS } from '../ledger/evidence-registry-ledger.js'

/**
 * EIP-712 types of a key binding proof, as the Service DID Registry hashes
 * them. Fixed here, never taken from the context: a context with other types is refused.
 */
export const SERVICE_KEY_BINDING_TYPES = {
    ServiceKeyBinding: [
        { name: 'operation', type: 'uint8' },
        { name: 'controllerDid', type: 'bytes32' },
        { name: 'serviceDid', type: 'bytes32' },
        { name: 'ellipticType', type: 'uint8' },
        { name: 'keyFormat', type: 'uint8' },
        { name: 'publicKey', type: 'bytes' },
        { name: 'labelHash', type: 'bytes32' },
        { name: 'expiresAt', type: 'uint256' },
        { name: 'nonce', type: 'uint256' },
        { name: 'deadline', type: 'uint256' },
    ],
}

/** Operations the Stamp key may consent to, with their on-chain code. */
const KEY_BINDING_OPERATION = {
    REGISTER_SERVICE_DID: 5,
    ROTATE_SERVICE_SIGNING_KEY: 6,
} as const

const DOMAIN_NAME = 'ISBE DID Key Binding'
const SECP256K1 = 1
// X||Y, 64 bytes: the only form the Service DID API sends.
const RAW_XY_64 = 1

/** What POST …/proof-context of the Service DID API returns; only the fields used here. */
export interface KeyBindingProofContext {
    operation: string
    domain: { name: string; version: string; chainId: string; verifyingContract: string; salt: string }
    types: unknown
    primaryType: string
    message: Record<string, string | number> & { publicKey: string; nonce: string | number; deadline: string | number }
    digest: string
    expectedSigner: string
}

/** The keyProof member of a Service DID registration or rotation. */
export interface KeyProof {
    nonce: string
    deadline: string
    signature: string
}

export class KeyBindingContextError extends Error {
    constructor(reason: string) {
        super(`Refusing to sign the key binding proof: ${reason}`)
        this.name = 'KeyBindingContextError'
    }
}

/**
 * Signs, with the Stamp key, its consent to be bound to a Service DID. Nothing in the
 * context is trusted blindly: the types are fixed, the registry must be the governance
 * diamond, the key and signer must be this wallet's and the digest is recomputed from the
 * fields before signing.
 */
export async function signKeyBindingProof(context: KeyBindingProofContext, wallet: BaseWallet, nowMs: number = Date.now()): Promise<KeyProof> {
    const { domain, message } = context
    const expectedOperation = KEY_BINDING_OPERATION[context.operation as keyof typeof KEY_BINDING_OPERATION]
    if (expectedOperation === undefined) throw new KeyBindingContextError(`unknown operation ${context.operation}`)
    if (Number(message.operation) !== expectedOperation) {
        throw new KeyBindingContextError(`operation ${context.operation} does not match the message (${message.operation})`)
    }
    if (context.primaryType !== 'ServiceKeyBinding' || JSON.stringify(context.types) !== JSON.stringify(SERVICE_KEY_BINDING_TYPES)) {
        throw new KeyBindingContextError('not a ServiceKeyBinding typed message')
    }
    if (domain.name !== DOMAIN_NAME || domain.version !== '1') throw new KeyBindingContextError(`unexpected domain ${domain.name} v${domain.version}`)
    if (getAddress(domain.verifyingContract) !== getAddress(DID_REGISTRY_ADDRESS)) {
        throw new KeyBindingContextError(`registry ${domain.verifyingContract} is not the ISBE Service DID Registry ${DID_REGISTRY_ADDRESS}`)
    }
    if (getAddress(context.expectedSigner) !== wallet.address) {
        throw new KeyBindingContextError(`it is for key ${context.expectedSigner}, and this instance's key is ${wallet.address}`)
    }
    const ownKey = `0x${wallet.signingKey.publicKey.slice(4)}`
    if (String(message.publicKey).toLowerCase() !== ownKey || Number(message.keyFormat) !== RAW_XY_64 || Number(message.ellipticType) !== SECP256K1) {
        throw new KeyBindingContextError("the key to bind is not this instance's key")
    }
    if (BigInt(message.deadline) * 1000n <= BigInt(nowMs)) throw new KeyBindingContextError('its deadline has passed: ask for a new proof context')
    const digest = TypedDataEncoder.hash(domain, SERVICE_KEY_BINDING_TYPES, message)
    if (digest !== context.digest.toLowerCase()) throw new KeyBindingContextError(`digest ${context.digest} does not match its fields (${digest})`)

    const signature = await wallet.signTypedData(domain, SERVICE_KEY_BINDING_TYPES, message)
    return { nonce: String(message.nonce), deadline: String(message.deadline), signature }
}

/** One line for the person signing to check before sending the proof anywhere. */
export function describeKeyBindingProof(context: KeyBindingProofContext): string {
    const until = new Date(Number(context.message.deadline) * 1000).toISOString()
    return (
        `${context.operation} on chain ${context.domain.chainId}, entity ${String(context.message.controllerDid)}, ` +
        `service ${String(context.message.serviceDid)}, key ${context.expectedSigner}, valid until ${until}`
    )
}
