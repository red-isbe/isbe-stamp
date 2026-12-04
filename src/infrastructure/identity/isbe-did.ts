import { AbiCoder, dataSlice, decodeBase58, encodeBase58, keccak256, toBeHex, zeroPadBytes } from 'ethers'

/** Deployment segment of a did:isbe, as used by the ISBE DID CLI (did-gen --modelDeploy). */
export const DID_NETWORK = {
    PRODUCTION: 'uc',
    PREPRODUCTION: 'uc-pre',
    DEVELOPMENT: 'uc-dev',
} as const

export type DidNetwork = (typeof DID_NETWORK)[keyof typeof DID_NETWORK]

export interface IsbeDid {
    /** did:isbe:<network>:z<base58btc>, as shown to people and in DID documents. */
    text: string
    network: DidNetwork
    /** On-chain form used by the registry: 0x00 version byte, 19 id bytes, 12 zero bytes. */
    bytes32: string
}

const BYTES32_PATTERN = /^0x00[0-9a-f]{38}0{24}$/i
const DID_PATTERN = /^did:isbe:(uc|uc-pre|uc-dev):z([1-9A-HJ-NP-Za-km-z]+)$/
// 20 bytes starting with the 0x00 version byte: the value must fit in 19 bytes.
const MAX_ID = 1n << 152n

export class InvalidDidError extends Error {
    constructor(value: string, reason: string) {
        super(`Invalid did:isbe "${value}": ${reason}`)
        this.name = 'InvalidDidError'
    }
}

export function parseIsbeDid(text: string): IsbeDid {
    const match = DID_PATTERN.exec(text)
    if (match === null) {
        throw new InvalidDidError(text, 'expected did:isbe:<uc|uc-pre|uc-dev>:z<base58btc>')
    }
    const [, network, encoded] = match as unknown as [string, DidNetwork, string]
    const value = decodeBase58(encoded)
    if (value >= MAX_ID) throw new InvalidDidError(text, 'identifier longer than 20 bytes or wrong version')
    return { text, network, bytes32: zeroPadBytes(toBeHex(value, 20), 32) }
}

/**
 * The did:isbe of a registry bytes32 on the given deployment: the registry stores the
 * identifier without the network segment, so the caller must know it.
 */
export function isbeDidFromBytes32(bytes32: string, network: DidNetwork): IsbeDid {
    if (!BYTES32_PATTERN.test(bytes32)) throw new InvalidDidError(bytes32, 'not a registry bytes32 (0x00 version byte, 19 id bytes, 12 zero bytes)')
    return parseIsbeDid(`did:isbe:${network}:z${encodeBase58(dataSlice(bytes32, 0, 20))}`)
}

/**
 * Service DID (did:isbe:svc, ISBE-ART-00007) of an entity: the identity Stamp signs
 * with. Given as bytes32 only, the controller and nonce are unknown until read from the
 * Service DID Registry.
 */
export interface ServiceDid {
    bytes32: string
    /** did:isbe:svc:<network>:z<base58btc>:<nonce>; null when given as bytes32. */
    text: string | null
    controller: IsbeDid | null
    nonce: bigint | null
}

const SERVICE_DID_PATTERN = /^did:isbe:svc:(uc|uc-pre|uc-dev):(z[1-9A-HJ-NP-Za-km-z]+):(\d+)$/
const SERVICE_BYTES32_PATTERN = /^0x[0-9a-fA-F]{64}$/
const MAX_NONCE = (1n << 64n) - 1n

/** Registry key of a Service DID: keccak256(abi.encode(controllerDid, uint64 nonce)). */
export function serviceDidBytes32(controllerDid: string, nonce: bigint): string {
    return keccak256(AbiCoder.defaultAbiCoder().encode(['bytes32', 'uint64'], [controllerDid, nonce]))
}

export function serviceDidText(controller: IsbeDid, nonce: bigint): string {
    return controller.text.replace(/^did:isbe:/, 'did:isbe:svc:') + `:${nonce}`
}

/** Accepts did:isbe:svc:<network>:z<base58btc>:<nonce> or the registry bytes32. */
export function parseServiceDid(value: string): ServiceDid {
    if (SERVICE_BYTES32_PATTERN.test(value)) return { bytes32: value.toLowerCase(), text: null, controller: null, nonce: null }
    const match = SERVICE_DID_PATTERN.exec(value)
    if (match === null) {
        throw new InvalidDidError(value, 'expected did:isbe:svc:<uc|uc-pre|uc-dev>:z<base58btc>:<nonce> or a 0x-prefixed bytes32')
    }
    const [, network, id, nonceText] = match as unknown as [string, DidNetwork, string, string]
    const nonce = BigInt(nonceText)
    if (nonce === 0n || nonce > MAX_NONCE) throw new InvalidDidError(value, 'nonce must be between 1 and 2^64-1')
    const controller = parseIsbeDid(`did:isbe:${network}:${id}`)
    return { bytes32: serviceDidBytes32(controller.bytes32, nonce), text: value, controller, nonce }
}
