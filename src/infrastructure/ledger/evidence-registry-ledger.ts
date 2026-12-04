import { Contract, ZeroHash, getAddress, id, isError, type EventLog, type Result, type Signer, type TransactionReceipt } from 'ethers'
import {
    INCLUSION_OUTCOME,
    type EvidenceLedger,
    type InclusionResult,
    type OwnRecord,
    type PreviousSubmission,
    type SubmittedTransaction,
} from '../../application/ports/evidence-ledger.js'
import type { BlockInclusion } from '../../domain/evidence.js'
import type { Sha256Hex } from '../../domain/hash.js'
import {
    isbeDidFromBytes32,
    parseIsbeDid,
    serviceDidText,
    type DidNetwork,
    type IsbeDid,
    type ServiceDid,
} from '../identity/isbe-did.js'
import { describeRevert } from './describe-revert.js'
import { sendWithNonce } from './transaction-sender.js'

export const EVIDENCE_REGISTRY_ABI = [
    // Service DID flow: the record is attributed to the entity DID that controls the Service DID.
    'function registerEvidence(bytes32 serviceDid, bytes32 hash, bytes32 parentHash) returns (bytes32 did, tuple(address signer, uint48 blockNumber, uint48 timestamp, bytes32 parentHash) record, bool alreadyRegistered)',
    'function getEvidenceRecord(bytes32 hash, bytes32 did) view returns (tuple(address signer, uint48 blockNumber, uint48 timestamp, bytes32 parentHash) record)',
    'function existsEvidence(bytes32 hash, bytes32 did) view returns (bool exists_)',
    'function getEvidenceRecordsCount(bytes32 hash) view returns (uint256 count)',
    'function getEvidenceRecords(bytes32 hash, uint256 pageIndex, uint256 pageLength) view returns (bytes32[] dids, tuple(address signer, uint48 blockNumber, uint48 timestamp, bytes32 parentHash)[] records)',
    'event EvidenceRegistered(bytes32 indexed hash, bytes32 indexed did, address indexed signer, bytes32 serviceDid, bytes32 parentHash, uint256 blockNumber, uint256 timestamp)',
    // Role flow: an account holding HASH_TIMESTAMP_ROLE in this proxy, without any DID.
    'function registerEvidenceWithRole(bytes32 hash, bytes32 parentHash) returns (tuple(address signer, uint48 blockNumber, uint48 timestamp, bytes32 parentHash) record, bool alreadyRegistered)',
    'function getEvidenceRecordByAccount(bytes32 hash, address account) view returns (tuple(address signer, uint48 blockNumber, uint48 timestamp, bytes32 parentHash) record)',
    'function existsEvidenceByAccount(bytes32 hash, address account) view returns (bool exists_)',
    'function getAccountEvidenceRecordsCount(bytes32 hash) view returns (uint256 count)',
    'function getAccountEvidenceRecords(bytes32 hash, uint256 pageIndex, uint256 pageLength) view returns (address[] accounts, tuple(address signer, uint48 blockNumber, uint48 timestamp, bytes32 parentHash)[] records)',
    // Roles granted to the address itself: what the role flow requires (hasRole also counts DID roles).
    'function getRolesByAccountCount(address account) view returns (uint256)',
    'function getRolesByAccount(address account, uint256 pageIndex, uint256 pageLength) view returns (bytes32[] roles)',
    'event EvidenceRegisteredByAccount(bytes32 indexed hash, address indexed account, bytes32 parentHash, uint256 blockNumber, uint256 timestamp)',
    // Deployments before the dual authorisation required the role on the entity DID.
    'error EntityNotRegistered(bytes32 did)',
    'error ServiceDidNotActive(bytes32 serviceDid)',
    'error SignerNotServiceKey(bytes32 serviceDid, address signer)',
    // The entity behind the Service DID has no capabilityInvocation in force (revoked or expired).
    'error OrganisationNotOperative(bytes32 did)',
    'error ParentNotRegistered(bytes32 parentHash, bytes32 did)',
    'error ParentNotRegisteredByAccount(bytes32 parentHash, address account)',
    'error AccountHasNoRole(address account, bytes32 role)',
    'error IsPaused()',
    'error EmptyBytes32()',
] as const

/** keccak256('isbe.contracts.role.hash.timestamp'): granted per account in each evidence proxy. */
export const HASH_TIMESTAMP_ROLE = '0x3bb8341caefb6dc4800c130d6d6d2789f8c4e534bc168ff9a7eda2e2831a721f'

/**
 * The DID and Service DID registries live in the governance diamond, at the same address on
 * every ISBE network.
 */
export const DID_REGISTRY_ADDRESS = '0x00000000000000000000000000000000000015BE'
export const DID_REGISTRY_ABI = [
    'function getDidDocument(bytes32 did) view returns (string baseDocument, string[] alsoKnownAs, bytes32[] controllers)',
    'function isServiceDidActive(bytes32 serviceDid) view returns (bool active)',
    'function getServiceDid(bytes32 serviceDid) view returns (tuple(bytes32 controllerDid, bytes32 labelHash, bytes32 pubKeyX, bytes32 pubKeyY, uint64 expiresAt, uint8 ellipticType, uint64 nonce, bool deactivated, bool exists, uint64 registeredAt, uint64 updatedAt) record)',
    'function signingKeyAddressOf(bytes32 serviceDid) view returns (address signingKeyAddress)',
] as const

// Any hash works for the readiness dry run; a fixed one keeps it reproducible.
const READINESS_PROBE_HASH = id('isbe-stamp:readiness-probe')

/**
 * The on-chain DID is 32 bytes without the network segment (uc, uc-pre, uc-dev); the full
 * did:isbe is the `id` of the DID document the registry stores. Registries that store only a
 * base document without `id` need the network from configuration: DID_NETWORK, which the id
 * must then match, or else the network named in SERVICE_DID.
 */
async function readDid(registry: Contract, bytes32: string, network: DidNetwork | undefined, fallback: DidNetwork | undefined): Promise<IsbeDid> {
    const { baseDocument } = (await registry.getFunction('getDidDocument').staticCall(bytes32)) as { baseDocument: string }
    let text: unknown
    try {
        text = (JSON.parse(baseDocument) as { id?: unknown }).id
    } catch {
        text = undefined
    }
    if (typeof text !== 'string') {
        const known = network ?? fallback
        if (known === undefined) throw new Error(`DID document of ${bytes32} has no id: set DID_NETWORK (uc, uc-pre or uc-dev)`)
        return isbeDidFromBytes32(bytes32, known)
    }
    const did = parseIsbeDid(text)
    if (did.bytes32 !== bytes32) throw new Error(`DID document id ${text} does not match ${bytes32}`)
    if (network !== undefined && did.network !== network) throw new Error(`DID ${text} is not on DID_NETWORK ${network}`)
    return did
}

interface ServiceDidRecord {
    controllerDid: string
    nonce: bigint
    expiresAt: bigint
}

/**
 * Checks in the Service DID Registry what the contract checks on every registration, so a
 * wrong SERVICE_DID or keystore stops Stamp with a precise reason: the Service DID is
 * active and its current signing key is the keystore's. Returns its controller and nonce.
 */
async function readServiceDid(registry: Contract, serviceDid: ServiceDid, signerAddress: string): Promise<ServiceDidRecord> {
    const name = serviceDid.text ?? serviceDid.bytes32
    if (!((await registry.getFunction('isServiceDidActive').staticCall(serviceDid.bytes32)) as boolean)) {
        throw new Error(`Service DID ${name} is not active: not registered, expired or deactivated`)
    }
    const record = (await registry.getFunction('getServiceDid').staticCall(serviceDid.bytes32)) as ServiceDidRecord
    const key = (await registry.getFunction('signingKeyAddressOf').staticCall(serviceDid.bytes32)) as string
    if (getAddress(key) !== getAddress(signerAddress)) {
        throw new Error(`Service DID ${name} signs with ${key}, but the keystore key is ${signerAddress}`)
    }
    return record
}

interface OnChainRecord {
    signer: string
    blockNumber: bigint
    timestamp: bigint
    parentHash: string
}

/**
 * Who the registrations of this instance are attributed to on-chain:
 * - SERVICE_DID: the entity DID that controls the Service DID Stamp signs as
 *   (registerEvidence, event EvidenceRegistered).
 * - ACCOUNT: Stamp's own account, which holds HASH_TIMESTAMP_ROLE in the evidence proxy and
 *   has no DID (registerEvidenceWithRole, event EvidenceRegisteredByAccount).
 * The contract keeps both kinds apart, and so does Stamp: an account is never a DID.
 */
export const ATTRIBUTION = {
    SERVICE_DID: 'service-did',
    ACCOUNT: 'account',
} as const

export type Attribution = (typeof ATTRIBUTION)[keyof typeof ATTRIBUTION]

/**
 * EvidenceLedger over the EvidenceRegistry evidence registry. Both attributions share the
 * same submission, nonce and inclusion handling; only the entry point, the record lookup and
 * the event differ.
 *
 * Stamp learns its identity at startup (connect / connectAsAccount) and checks before every
 * submission, with a dry run, that the contract still accepts it as that identity.
 */
export class EvidenceRegistryLedger implements EvidenceLedger {
    readonly issuerDid: string | null
    readonly issuerAccount: string | null
    private readonly contract: Contract
    /** Entity DID in its on-chain bytes32 form; null for an account. */
    private readonly entityDid: string | null

    private constructor(
        private readonly signer: Signer,
        contractAddress: string,
        readonly attribution: Attribution,
        /** Entity DID that controls the Service DID, as resolved by the contract; null for an account. */
        readonly did: IsbeDid | null,
        /** Service DID Stamp signs as, with its full text; null for an account. */
        readonly serviceDid: (ServiceDid & { text: string }) | null,
        /** Checksummed address the records are attributed to; null for a Service DID. */
        readonly account: string | null
    ) {
        this.contract = new Contract(contractAddress, EVIDENCE_REGISTRY_ABI, signer)
        this.issuerDid = did?.text ?? null
        this.entityDid = did?.bytes32 ?? null
        this.issuerAccount = account
    }

    /**
     * Connects as the entity that controls the Service DID. It checks the Service DID and its
     * key in the registry, then a dry-run registration makes the contract resolve the entity,
     * so an inactive Service DID or a key that is not its current one stops Stamp with the
     * decoded reason. No role is needed: the active Service DID is the authorisation.
     */
    static async connect(signer: Signer, contractAddress: string, serviceDid: ServiceDid, didNetwork?: DidNetwork): Promise<EvidenceRegistryLedger> {
        const configuredNetwork = serviceDid.controller?.network
        if (didNetwork !== undefined && configuredNetwork !== undefined && didNetwork !== configuredNetwork) {
            throw new Error(`SERVICE_DID ${serviceDid.text ?? ''} is not on DID_NETWORK ${didNetwork}`)
        }
        const registry = new Contract(DID_REGISTRY_ADDRESS, DID_REGISTRY_ABI, signer)
        const service = await readServiceDid(registry, serviceDid, await signer.getAddress())

        const contract = new Contract(contractAddress, EVIDENCE_REGISTRY_ABI, signer)
        let resolved: string
        try {
            ;[resolved] = (await contract.getFunction('registerEvidence').staticCall(serviceDid.bytes32, READINESS_PROBE_HASH, ZeroHash)) as [string]
        } catch (error) {
            throw new Error(`Evidence registry rejects this instance: ${describeRevert(error)}`)
        }
        if (resolved !== service.controllerDid) {
            throw new Error(`Evidence registry resolves Service DID ${serviceDid.bytes32} to ${resolved}, not to its controller ${service.controllerDid}`)
        }
        const did = await readDid(registry, resolved, didNetwork, configuredNetwork)
        const text = serviceDidText(did, service.nonce)
        // The bytes32 already binds controller and nonce; the text must also name the same network.
        if (serviceDid.text !== null && serviceDid.text !== text) {
            throw new Error(`SERVICE_DID ${serviceDid.text} does not match the registered ${text}`)
        }
        return new EvidenceRegistryLedger(
            signer,
            contractAddress,
            ATTRIBUTION.SERVICE_DID,
            did,
            { bytes32: serviceDid.bytes32, text, controller: did, nonce: service.nonce },
            null
        )
    }

    /**
     * Connects as Stamp's own account, which must hold HASH_TIMESTAMP_ROLE granted to its
     * address in this evidence proxy (a role in another proxy, such as HashTimestamp v1, or
     * on a DID, does not count). Nothing involves a DID: the records are attributed to the
     * account. The dry run makes the contract itself confirm the role.
     */
    static async connectAsAccount(signer: Signer, contractAddress: string): Promise<EvidenceRegistryLedger> {
        const account = getAddress(await signer.getAddress())
        const contract = new Contract(contractAddress, EVIDENCE_REGISTRY_ABI, signer)
        try {
            await contract.getFunction('registerEvidenceWithRole').staticCall(READINESS_PROBE_HASH, ZeroHash)
        } catch (error) {
            throw new Error(`Evidence registry rejects this instance: ${describeRevert(error)}`)
        }
        return new EvidenceRegistryLedger(signer, contractAddress, ATTRIBUTION.ACCOUNT, null, null, account)
    }

    /** This instance's record for this hash, with the original transaction taken from its event. */
    async findOwnRegistration(hash: Sha256Hex): Promise<OwnRecord | null> {
        const record = (
            this.account === null
                ? await this.contract.getFunction('getEvidenceRecord').staticCall(hash, this.entityDid)
                : await this.contract.getFunction('getEvidenceRecordByAccount').staticCall(hash, this.account)
        ) as OnChainRecord
        if (record.blockNumber === 0n) return null
        const block = Number(record.blockNumber)
        const filter =
            this.account === null
                ? this.contract.filters.EvidenceRegistered?.(hash, this.entityDid)
                : this.contract.filters.EvidenceRegisteredByAccount?.(hash, this.account)
        if (filter === undefined) throw new Error('Evidence event missing from ABI')
        // The event is emitted exactly once per (hash, identity), in the block the record stores.
        const [event] = (await this.contract.queryFilter(filter, block, block)) as EventLog[]
        if (event === undefined) throw new Error(`Evidence event not found in block ${block} for ${hash}`)
        return {
            transactionHash: event.transactionHash,
            blockNumber: record.blockNumber,
            registeredAt: new Date(Number(record.timestamp) * 1000),
            // With a Service DID it may be another Service DID key of the same entity.
            signer: record.signer,
            parentHash: record.parentHash === ZeroHash ? null : (record.parentHash.toLowerCase() as Sha256Hex),
        }
    }

    async submitRegistration(
        hash: Sha256Hex,
        parentHash: Sha256Hex | null,
        replacing: PreviousSubmission | null = null
    ): Promise<SubmittedTransaction> {
        const parent = parentHash ?? ZeroHash
        // Dry run first: a revert or a key bound to another DID is reported without spending gas.
        await this.dryRun(hash, parent)
        if (this.serviceDid === null) {
            const register = this.contract.getFunction('registerEvidenceWithRole')
            return sendWithNonce(this.signer, (overrides) => register.send(hash, parent, overrides), replacing)
        }
        const serviceDid = this.serviceDid.bytes32
        const register = this.contract.getFunction('registerEvidence')
        return sendWithNonce(this.signer, (overrides) => register.send(serviceDid, hash, parent, overrides), replacing)
    }

    async awaitInclusion(transactionHash: string, timeoutMs: number): Promise<InclusionResult> {
        const provider = this.signer.provider
        if (provider === null) throw new Error('Signer has no provider')
        let receipt: TransactionReceipt | null
        try {
            // QBFT has immediate finality: one confirmation is final.
            receipt = await provider.waitForTransaction(transactionHash, 1, timeoutMs)
        } catch (error) {
            if (isError(error, 'TIMEOUT')) {
                return { outcome: INCLUSION_OUTCOME.TIMED_OUT, inclusion: null, reason: `Not included within ${timeoutMs} ms` }
            }
            throw error
        }
        if (receipt === null) {
            return { outcome: INCLUSION_OUTCOME.TIMED_OUT, inclusion: null, reason: 'Transaction not found' }
        }
        if (receipt.status !== 1) {
            return { outcome: INCLUSION_OUTCOME.REVERTED, inclusion: null, reason: 'Transaction reverted' }
        }
        for (const log of receipt.logs) {
            const parsed = this.contract.interface.parseLog(log)
            if (parsed === null) continue
            const mismatch = this.mismatchOf(parsed.name, parsed.args)
            if (mismatch === undefined) continue
            // Never record locally an evidence the chain attributes to another identity.
            if (mismatch !== null) return { outcome: INCLUSION_OUTCOME.REVERTED, inclusion: null, reason: mismatch }
            return {
                outcome: INCLUSION_OUTCOME.INCLUDED,
                inclusion: {
                    transactionHash: receipt.hash,
                    blockNumber: BigInt(receipt.blockNumber),
                    registeredAt: new Date(Number(parsed.args.getValue('timestamp')) * 1000),
                    // The role flow has no separate signer: the account is the sender.
                    signer: (this.account === null ? parsed.args.getValue('signer') : parsed.args.getValue('account')) as string,
                },
                reason: null,
            }
        }
        // No event: the pair was registered meanwhile (a duplicate never emits). Use the original.
        return this.existingFromTransaction(transactionHash)
    }

    /**
     * For this instance's own event: null when it names this identity, the reason otherwise.
     * Undefined for any other event, which is skipped.
     */
    private mismatchOf(name: string, args: Result): string | null | undefined {
        if (this.account !== null) {
            if (name !== 'EvidenceRegisteredByAccount') return undefined
            const account = args.getValue('account') as string
            return getAddress(account) === this.account ? null : `Registered for account ${account}, not ${this.account}`
        }
        if (name !== 'EvidenceRegistered' || this.serviceDid === null) return undefined
        const did = args.getValue('did') as string
        if (did !== this.entityDid) return `Registered for DID ${did}, not the entity DID`
        const serviceDid = args.getValue('serviceDid') as string
        if (serviceDid !== this.serviceDid.bytes32) return `Registered through Service DID ${serviceDid}, not ${this.serviceDid.text}`
        return null
    }

    /** Simulates the registration: the contract must still accept this identity. */
    private async dryRun(hash: string, parentHash: string): Promise<void> {
        if (this.serviceDid === null) {
            try {
                await this.contract.getFunction('registerEvidenceWithRole').staticCall(hash, parentHash)
            } catch (error) {
                throw new Error(describeRevert(error))
            }
            return
        }
        let resolvedDid: string
        try {
            ;[resolvedDid] = (await this.contract.getFunction('registerEvidence').staticCall(this.serviceDid.bytes32, hash, parentHash)) as [string]
        } catch (error) {
            throw new Error(describeRevert(error))
        }
        if (resolvedDid !== this.entityDid) {
            throw new Error(`Service DID ${this.serviceDid.text} now resolves to DID ${resolvedDid}, not to ${this.issuerDid ?? '?'}`)
        }
    }

    private async existingFromTransaction(transactionHash: string): Promise<InclusionResult> {
        const transaction = await this.signer.provider?.getTransaction(transactionHash)
        const parsed = transaction === null || transaction === undefined
            ? null
            : this.contract.interface.parseTransaction(transaction)
        const hash = parsed?.args.getValue('hash') as Sha256Hex | undefined
        const own = hash === undefined ? null : await this.findOwnRegistration(hash)
        if (own === null) return { outcome: INCLUSION_OUTCOME.REVERTED, inclusion: null, reason: 'Included without evidence event' }
        // Same shape as a new inclusion: the parentHash belongs to the record, not to the inclusion.
        const { parentHash: _parentHash, ...inclusion } = own
        return { outcome: INCLUSION_OUTCOME.INCLUDED, inclusion, reason: null }
    }
}
