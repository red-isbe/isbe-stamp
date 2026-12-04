import { DID_NETWORK, type DidNetwork } from '../identity/isbe-did.js'

/**
 * What Stamp knows of each public ISBE network, recognised by the chain id its RPC serves.
 * Released with the image: an entity on PRE or PRO gives only its RPC URL, and a change of
 * any of these values comes with a new release. The variables in .env still win, for local
 * and development networks (the local Besu network reuses PRE's chain id).
 */
export interface IsbeNetwork {
    name: string
    chainId: number
    /** Proxy of the EvidenceRegistry use case. */
    evidenceRegistry: string
    /** Public verification portal the stamp's QR code points to (<portal>/<hash>). */
    verifierUrl: string
    didNetwork: DidNetwork
}

export const ISBE_NETWORKS: readonly IsbeNetwork[] = [
    {
        name: 'ISBE PRE',
        chainId: 11073,
        evidenceRegistry: '0xD44c2BcE325c2165b675E2969c8a1046444b63E4',
        verifierUrl: 'https://verifier.pre.portal.redisbe.com',
        didNetwork: DID_NETWORK.PREPRODUCTION,
    },
    {
        name: 'ISBE PRO',
        chainId: 33073,
        evidenceRegistry: '0xCf6eb311780F49BcD8A49c9d9AF17A1f79d9842B',
        verifierUrl: 'https://verifier.portal.redisbe.com',
        didNetwork: DID_NETWORK.PRODUCTION,
    },
]

/** Where the QR points when neither .env nor the network says: ISBE's production portal. */
export const DEFAULT_VERIFIER_URL = 'https://verifier.portal.redisbe.com'

export function isbeNetwork(chainId: number | null | undefined): IsbeNetwork | null {
    if (chainId === null || chainId === undefined) return null
    return ISBE_NETWORKS.find((network) => network.chainId === chainId) ?? null
}

/** The verification portal for a network: .env first, then the known network, then production. */
export function verificationBaseUrl(override: string | undefined, chainId: number | null): string {
    return override ?? isbeNetwork(chainId)?.verifierUrl ?? DEFAULT_VERIFIER_URL
}
