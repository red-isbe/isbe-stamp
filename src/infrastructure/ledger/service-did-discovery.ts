import { Contract, isCallException, type ContractRunner } from 'ethers'
import { parseServiceDid, type ServiceDid } from '../identity/isbe-did.js'
import type { ServiceDidSelection } from '../persistence/service-did-selection-store.js'
import { DID_REGISTRY_ADDRESS } from './evidence-registry-ledger.js'

/** Where the Service DID Stamp signs as came from. */
export const SERVICE_DID_ORIGIN = {
    /** SERVICE_DID in the configuration: always wins. */
    CONFIGURED: 'configured',
    /** Remembered from a previous start for this network, registry and key. */
    PERSISTED: 'persisted',
    /** Found in the Service DID Registry by the Stamp key's address. */
    DISCOVERED: 'discovered',
} as const

export type ServiceDidOrigin = (typeof SERVICE_DID_ORIGIN)[keyof typeof SERVICE_DID_ORIGIN]

/** The Service DID Registry's address index (ISBE contracts PR #73), as discovery uses it. */
export interface ServiceDidDirectory {
    /** Every Service DID indexed under the address; null when the registry has no address index. */
    serviceDidsOf(address: string): Promise<string[] | null>
    /** The usable Service DID the registry resolves the address to, or zero. */
    serviceDidOf(address: string): Promise<string>
    isActive(serviceDid: string): Promise<boolean>
    nonceOf(serviceDid: string): Promise<bigint>
}

const ZERO = `0x${'0'.repeat(64)}`

const DIRECTORY_ABI = [
    'function serviceDidsOf(address signingKeyAddress) view returns (bytes32[] serviceDids)',
    'function serviceDidOf(address signingKeyAddress) view returns (bytes32 serviceDid)',
    'function isServiceDidActive(bytes32 serviceDid) view returns (bool active)',
    'function getServiceDid(bytes32 serviceDid) view returns (tuple(bytes32 controllerDid, bytes32 labelHash, bytes32 pubKeyX, bytes32 pubKeyY, uint64 expiresAt, uint8 ellipticType, uint64 nonce, bool deactivated, bool exists, uint64 registeredAt, uint64 updatedAt) record)',
] as const

/** The directory in the governance diamond. */
export class RegistryServiceDidDirectory implements ServiceDidDirectory {
    private readonly registry: Contract

    constructor(runner: ContractRunner) {
        this.registry = new Contract(DID_REGISTRY_ADDRESS, DIRECTORY_ABI, runner)
    }

    async serviceDidsOf(address: string): Promise<string[] | null> {
        try {
            return [...((await this.registry.getFunction('serviceDidsOf').staticCall(address)) as string[])]
        } catch (error) {
            // A diamond without the selector reverts: a registry from before the address index.
            if (isCallException(error)) return null
            throw error
        }
    }

    async serviceDidOf(address: string): Promise<string> {
        return (await this.registry.getFunction('serviceDidOf').staticCall(address)) as string
    }

    async isActive(serviceDid: string): Promise<boolean> {
        return (await this.registry.getFunction('isServiceDidActive').staticCall(serviceDid)) as boolean
    }

    async nonceOf(serviceDid: string): Promise<bigint> {
        return ((await this.registry.getFunction('getServiceDid').staticCall(serviceDid)) as { nonce: bigint }).nonce
    }
}

export interface ServiceDidChoice {
    serviceDid: ServiceDid
    origin: ServiceDidOrigin
}

/**
 * Chooses the Service DID to sign as, never switching identity silently: SERVICE_DID wins,
 * then the selection remembered for this network, registry and key, and only without
 * either the registry is asked. Discovery takes the key's only active Service DID, the one
 * serviceDidOf also resolves; with several, the operator chooses once with SERVICE_DID.
 * The choice is validated afterwards, when the ledger connects.
 */
export async function chooseServiceDid(options: {
    configured: ServiceDid | null
    persisted: ServiceDidSelection | null
    directory: ServiceDidDirectory
    signerAddress: string
}): Promise<ServiceDidChoice> {
    const { configured, persisted, directory, signerAddress } = options
    if (configured !== null) return { serviceDid: configured, origin: SERVICE_DID_ORIGIN.CONFIGURED }
    if (persisted !== null) return { serviceDid: parseServiceDid(persisted.serviceDid), origin: SERVICE_DID_ORIGIN.PERSISTED }

    const indexed = await directory.serviceDidsOf(signerAddress)
    if (indexed === null) {
        throw new Error('This network cannot find a Service DID by its key (no serviceDidsOf in the Service DID Registry): set SERVICE_DID')
    }
    const active: string[] = []
    for (const serviceDid of indexed) {
        if (await directory.isActive(serviceDid)) active.push(serviceDid.toLowerCase())
    }
    const [only] = active
    if (only === undefined) {
        throw new Error(`No active Service DID has the Stamp key ${signerAddress}: register it (docs/authorise-stamp.md), or set SERVICE_DID`)
    }
    if (active.length > 1) {
        const listed = await Promise.all(active.map(async (serviceDid) => `${serviceDid} (nonce ${await directory.nonceOf(serviceDid)})`))
        throw new Error(
            `The Stamp key ${signerAddress} is the key of ${active.length} active Service DIDs: ${listed.join(', ')}. ` +
                'Set SERVICE_DID to the one Stamp signs as; it is remembered from then on'
        )
    }
    const resolved = (await directory.serviceDidOf(signerAddress)).toLowerCase()
    if (resolved !== only) {
        const reason = resolved === ZERO ? 'none' : resolved
        throw new Error(`Service DID ${only} is active, but the registry resolves the Stamp key to ${reason}: check that your entity's DID is in force`)
    }
    return { serviceDid: parseServiceDid(only), origin: SERVICE_DID_ORIGIN.DISCOVERED }
}
