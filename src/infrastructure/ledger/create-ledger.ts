import { join } from 'node:path'
import { FetchRequest, JsonRpcProvider } from 'ethers'
import type { EvidenceLedger } from '../../application/ports/evidence-ledger.js'
import type { ChainSettings } from '../config/env.js'
import { FileServiceDidSelectionStore, type ServiceDidSelection } from '../persistence/service-did-selection-store.js'
import { DID_REGISTRY_ADDRESS, EvidenceRegistryLedger } from './evidence-registry-ledger.js'
import { createStampSigner } from './stamp-signer.js'
import { RegistryServiceDidDirectory, SERVICE_DID_ORIGIN, chooseServiceDid, type ServiceDidChoice } from './service-did-discovery.js'

// RPC gateways in front of the nodes may reject requests without a User-Agent, and ethers sends none in Node.
const USER_AGENT = 'isbe-stamp'
// A node that never answers must not leave the setup assistant waiting.
const RPC_TIMEOUT_MS = 15_000

export interface LedgerSetup {
    ledger: EvidenceLedger
    /** Human-readable description for the startup log; never contains secrets. */
    description: string
}

/**
 * Builds the ledger and checks before signing anything that the RPC serves the expected
 * chain, that there is a contract at the address, that the keystore key is the current key
 * of the Service DID and that the contract accepts it on behalf of the entity. A wrong RPC
 * or network fails here: the registry and the DIDs only exist on the right one.
 *
 * The Service DID comes from the settings (SERVICE_DID or the setup assistant's choice),
 * the selection remembered in the data volume, or the registry (chooseServiceDid); once
 * validated it is remembered for this network, registry and key, so restarts keep the
 * same identity.
 */
export async function connectLedger(chain: ChainSettings, dataDir: string): Promise<LedgerSetup> {
    const chainId = await readChainId(chain.rpcUrl)
    if (chain.chainId !== undefined && chainId !== chain.chainId) {
        throw new Error(`RPC_URL serves chain ${chainId}, not CHAIN_ID ${chain.chainId}`)
    }
    const provider = createProvider(chain.rpcUrl, chainId)

    if ((await provider.getCode(chain.contractAddress)) === '0x') {
        throw new Error(`No contract deployed at ${chain.contractAddress} on chain ${chainId}`)
    }
    const signer = await createStampSigner(chain, provider)
    const signerAddress = await signer.getAddress()
    const store = new FileServiceDidSelectionStore(join(dataDir, SELECTION_FILE))
    const key = { chainId, registry: DID_REGISTRY_ADDRESS, wallet: signerAddress }
    const persisted = await store.find(key)
    const choice = await chooseServiceDid({
        configured: chain.serviceDid ?? null,
        persisted,
        directory: new RegistryServiceDidDirectory(provider),
        signerAddress,
    })
    let ledger: EvidenceRegistryLedger
    try {
        ledger = await EvidenceRegistryLedger.connect(signer, chain.contractAddress, choice.serviceDid, chain.didNetwork)
    } catch (error) {
        throw new Error(`${error instanceof Error ? error.message : String(error)}${originHint(choice, persisted, store.path)}`)
    }
    if (ledger.serviceDid === null || ledger.did === null) throw new Error('Service DID ledger without Service DID')
    const { bytes32, text } = ledger.serviceDid
    if (persisted?.serviceDid !== bytes32 || persisted.text !== text) {
        await store.save({ ...key, serviceDid: bytes32, text, selectedAt: new Date().toISOString() })
    }
    const replaced = persisted !== null && persisted.serviceDid !== bytes32 ? `, replacing ${persisted.text}` : ''
    return {
        ledger,
        description:
            `evidence-registry at ${chain.contractAddress} on chain ${chainId}, entity ${ledger.did.text}, ` +
            `service ${text} (${bytes32}, ${choice.origin}${replaced}), signer ${signerAddress}`,
    }
}

/**
 * Role mode: builds the ledger for Stamp's own account, which must hold HASH_TIMESTAMP_ROLE
 * in this evidence proxy. Same network and contract checks as connectLedger; no Service DID
 * is chosen, validated or remembered, and records are attributed to the account.
 */
export async function connectAccountLedger(chain: ChainSettings): Promise<LedgerSetup> {
    const chainId = await readChainId(chain.rpcUrl)
    if (chain.chainId !== undefined && chainId !== chain.chainId) {
        throw new Error(`RPC_URL serves chain ${chainId}, not CHAIN_ID ${chain.chainId}`)
    }
    const provider = createProvider(chain.rpcUrl, chainId)
    if ((await provider.getCode(chain.contractAddress)) === '0x') {
        throw new Error(`No contract deployed at ${chain.contractAddress} on chain ${chainId}`)
    }
    const signer = await createStampSigner(chain, provider)
    const ledger = await EvidenceRegistryLedger.connectAsAccount(signer, chain.contractAddress)
    return {
        ledger,
        description: `evidence-registry at ${chain.contractAddress} on chain ${chainId}, account ${ledger.account ?? '?'} (HASH_TIMESTAMP_ROLE, no DID)`,
    }
}

/** One request per call: RPC gateways in front of the nodes may reject JSON-RPC batches. */
export function createProvider(rpcUrl: string, chainId: number): JsonRpcProvider {
    const request = new FetchRequest(rpcUrl)
    request.setHeader('user-agent', USER_AGENT)
    return new JsonRpcProvider(request, chainId, { staticNetwork: true, batchMaxCount: 1 })
}

/** Remembered Service DIDs, in the data volume next to the evidence record. */
const SELECTION_FILE = 'service-did.json'

/** Where to fix a Service DID the registry refuses, depending on where it came from. */
function originHint(choice: ServiceDidChoice, persisted: ServiceDidSelection | null, path: string): string {
    switch (choice.origin) {
        case SERVICE_DID_ORIGIN.CONFIGURED:
            return ' (SERVICE_DID)'
        case SERVICE_DID_ORIGIN.PERSISTED:
            return ` (remembered in ${path} since ${persisted?.selectedAt ?? '?'}: set SERVICE_DID to choose another)`
        case SERVICE_DID_ORIGIN.DISCOVERED:
            return ''
    }
}

/** Plain request, so a node that is down fails once with a reason that never shows the URL. */
export async function readChainId(rpcUrl: string): Promise<number> {
    let body: { result?: unknown }
    try {
        const response = await fetch(rpcUrl, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'user-agent': USER_AGENT },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
            signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
        })
        if (!response.ok) {
            // An RPC gateway answers a wrong or revoked access key with 401, 403 or 404.
            const hint = [401, 403, 404].includes(response.status) ? ': check the RPC URL and its access key' : ''
            throw new Error(`HTTP ${response.status}${hint}`)
        }
        body = (await response.json()) as { result?: unknown }
    } catch (error) {
        throw new Error(`RPC node unreachable (RPC_URL): ${error instanceof Error ? error.message : String(error)}`)
    }
    if (typeof body.result !== 'string') throw new Error('RPC node did not return a chain id (RPC_URL)')
    return Number(BigInt(body.result))
}
