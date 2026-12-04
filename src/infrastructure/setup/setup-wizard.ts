import { join } from 'node:path'
import {
    Contract,
    Interface,
    ZeroAddress,
    ZeroHash,
    formatEther,
    getAddress,
    id,
    isCallException,
    isError,
    keccak256,
    parseEther,
    toBeHex,
    toUtf8Bytes,
    type JsonRpcProvider,
} from 'ethers'
import type { EvidenceRegistryReader } from '../../application/ports/evidence-registry-reader.js'
import type { ChainOverrides } from '../config/env.js'
import { EvidenceRegistryContractReader } from '../ledger/evidence-registry-contract-reader.js'
import { InvalidDidError, parseIsbeDid, parseServiceDid, serviceDidText, type DidNetwork } from '../identity/isbe-did.js'
import { isbeNetwork } from '../config/isbe-networks.js'
import { ServiceDocumentError, evidenceEndpointOf, withEvidenceEndpoint } from '../identity/service-document.js'
import { SerialQueue } from '../concurrency/serial-queue.js'
import { connectAccountLedger, connectLedger, createProvider, readChainId, type LedgerSetup } from '../ledger/create-ledger.js'
import { REGISTRATION_MODE, type RegistrationMode } from '../config/env.js'
import { describeRevert } from '../ledger/describe-revert.js'
import { DID_REGISTRY_ABI, DID_REGISTRY_ADDRESS, HASH_TIMESTAMP_ROLE, EVIDENCE_REGISTRY_ABI } from '../ledger/evidence-registry-ledger.js'
import { FileServiceDidSelectionStore } from '../persistence/service-did-selection-store.js'
import {
    FileSetupStateStore,
    type AccessSettings,
    type ExternalTransaction,
    type ServiceDocumentUpdate,
    type SetupState,
} from '../persistence/setup-state-store.js'
import { transferTransaction, verifySignedTransaction, type UnsignedTransaction } from './external-transaction.js'
import { ensureStampKey, type StampKey, type StampKeyFiles } from './stamp-secrets.js'


/** The Service DID Registry's current registration: the controller signs it, no key proof. */
const REGISTRATION_ABI = [
    ...DID_REGISTRY_ABI,
    'function registerServiceDid(bytes32 controllerDid, bytes publicKey, uint8 ellipticType, bytes32 labelHash, uint256 expiresAt) returns (bytes32 serviceDid)',
    'function serviceDidsOf(address signingKeyAddress) view returns (bytes32[] serviceDids)',
    'event ServiceDidRegistered(bytes32 indexed serviceDid, bytes32 indexed controllerDid, bytes32 pubKeyX, bytes32 pubKeyY, uint8 ellipticType, bytes32 labelHash, uint256 expiresAt, uint64 nonce)',
    'error ControllerNotAuthorized(bytes32 did, address controller)',
    'error SigningKeyAlreadyInUse(bytes32 pubKeyX, bytes32 pubKeyY)',
    'error SigningKeyBoundToDid(bytes32 pubKeyX, bytes32 pubKeyY, bytes32 did)',
    'error InvalidExpiry(uint256 expiresAt)',
    'error ServiceDidAlreadyExists(bytes32 serviceDid)',
    'error InvalidPubKeyLength()',
    'function getServiceDocument(bytes32 serviceDid) view returns (string document)',
    'function updateServiceDocument(bytes32 serviceDid, string document) returns (bool success)',
    'error ServiceDidNotFound(bytes32 serviceDid)',
    'error ServiceDidIsDeactivated(bytes32 serviceDid)',
    'error ServiceDocumentTooLarge(uint256 length, uint256 maxLength)',
] as const

const EVIDENCE_ABI = EVIDENCE_REGISTRY_ABI

/** Read functions of EvidenceRegistry that Stamp calls: each must exist at the address. */
const REQUIRED_VIEWS: ReadonlyArray<[string, unknown[]]> = [
    ['getEvidenceRecordsCount', [ZeroHash]],
    ['getEvidenceRecords', [ZeroHash, 0, 1]],
    ['existsEvidence', [ZeroHash, ZeroHash]],
    ['getEvidenceRecord', [ZeroHash, ZeroHash]],
]

/** Also needed to register with HASH_TIMESTAMP_ROLE (dual authorisation of EvidenceRegistry). */
const ACCOUNT_VIEWS: ReadonlyArray<[string, unknown[]]> = [
    ['getAccountEvidenceRecordsCount', [ZeroHash]],
    ['getAccountEvidenceRecords', [ZeroHash, 0, 1]],
    ['getEvidenceRecordByAccount', [ZeroHash, ZeroAddress]],
    ['getRolesByAccountCount', [ZeroAddress]],
]

const SECP256K1 = 1
const DAY_SECONDS = 86_400
/** Used for the cost per document when the registration cannot be estimated yet. */
const FALLBACK_REGISTRATION_GAS = 300_000n
/** Each document is registered twice: the original and its stamped copy. */
const REGISTRATIONS_PER_DOCUMENT = 2n
/** The controller's gas estimate gets this margin, in percent. */
const GAS_MARGIN_PERCENT = 120n
const RECEIPT_WAIT_MS = 20_000
/**
 * After a receipt, how long a check that does not reflect it yet stays "waiting": behind a
 * balancer, the node that answers the next call may still be a few blocks behind.
 */
const CONFIRMATION_GRACE_MS = 120_000

/**
 * Every check is independent, so the page can say exactly what fails: an answering RPC is
 * not a configured instance (connectivity, network, contract, signer, Service DID, key
 * binding, entity and permission are each checked on their own).
 */
export const CHECK_ID = {
    /** The RPC URL answers. */
    ACCESS: 'access',
    /** It serves the expected chain id, with ISBE's governance contracts. */
    NETWORK: 'network',
    /** The evidence registry is there and exposes the EvidenceRegistry functions used. */
    CONTRACT: 'contract',
    KEY: 'key',
    SERVICE_DID: 'service-did',
    /** The Service DID's current signing key is Stamp's key. */
    KEY_BINDING: 'key-binding',
    /** The entity DID that controls the Service DID, resolved from the DID registry. */
    ENTITY: 'entity',
    /** Role mode only: HASH_TIMESTAMP_ROLE granted to Stamp's account in the evidence proxy. */
    ROLE: 'role',
    BALANCE: 'balance',
    REGISTRY: 'registry',
} as const

export type CheckId = (typeof CHECK_ID)[keyof typeof CHECK_ID]

/**
 * In evaluation order, per registration mode: a check runs only once the previous ones pass.
 * A Service DID needs no role; an account with the role needs no Service DID nor entity.
 */
const CHECKS_BY_MODE: Record<RegistrationMode, readonly CheckId[]> = {
    [REGISTRATION_MODE.SERVICE_DID]: Object.values(CHECK_ID).filter((id) => id !== CHECK_ID.ROLE),
    [REGISTRATION_MODE.ROLE]: Object.values(CHECK_ID).filter((id) => id !== CHECK_ID.SERVICE_DID && id !== CHECK_ID.KEY_BINDING && id !== CHECK_ID.ENTITY),
}

export const CHECK_STATE = {
    OK: 'ok',
    /** Something only a person can provide: an input, a signature, a grant. */
    MISSING: 'missing',
    /** Waiting for the chain. */
    WAITING: 'waiting',
    ERROR: 'error',
    /** Not checked yet: an earlier check has to pass first. */
    BLOCKED: 'blocked',
} as const

export type CheckState = (typeof CHECK_STATE)[keyof typeof CHECK_STATE]

export interface SetupCheck {
    id: CheckId
    state: CheckState
    detail: string
}

/** Settings that come from the environment (.env) and the assistant cannot change. */
export type SetupOverrides = ChainOverrides

export interface SetupLog {
    info(object: object, message: string): void
}

export interface SetupWizardOptions {
    dataDir: string
    keyFiles: StampKeyFiles
    overrides: SetupOverrides
    /**
     * Registration method fixed in .env (REGISTRATION_MODE, or SERVICE_DID); the assistant
     * cannot change it. Undefined: chosen in the assistant, Service DID by default.
     */
    fixedRegistrationMode?: RegistrationMode | undefined
    /** Every check passed: Stamp may register with this ledger. */
    onReady(setup: LedgerSetup): void
    /** The settings changed or no longer validate: registrations stop. */
    onBlocked(): void
    /** The RPC URL may carry an access key: it must be masked in every log line. */
    addSecret(secret: string): void
    /** Public address of the evidence endpoint (settings page), declared in the Service DID. */
    publicBaseUrl(): string | null
    log: SetupLog
    /** How the ledger is finally built, per method; the real chain adapters by default (tests replace them). */
    connectors?: { serviceDid: typeof connectLedger; account: typeof connectAccountLedger }
}

export class SetupInputError extends Error {
    constructor(message: string) {
        super(message)
        this.name = 'SetupInputError'
    }
}

/** A transaction Stamp prepared for the organisation to sign, as the assistant shows it. */
export interface ExternalTransactionView {
    unsignedTransaction: UnsignedTransaction
    preparedAt: string
    transactionHash: string | null
    sentAt: string | null
    failure: string | null
}

export interface ServiceDidView {
    bytes32: string
    text: string | null
    entityDid: string
    entityBytes32: string
    expiresAt: number
}

/** Where the registration method in use comes from. */
export const MODE_SOURCE = {
    /** Fixed in .env: the assistant shows it and cannot change it. */
    ENV: 'env',
    /** Chosen in the assistant or the settings page. */
    SETTINGS: 'settings',
    /** Nothing chosen yet: Service DID. */
    DEFAULT: 'default',
} as const

export type ModeSource = (typeof MODE_SOURCE)[keyof typeof MODE_SOURCE]

export interface SetupStatus {
    /** How Stamp is authorised to register: through a Service DID, or with HASH_TIMESTAMP_ROLE. */
    mode: RegistrationMode
    modeSource: ModeSource
    ready: boolean
    completedAt: string | null
    checks: SetupCheck[]
    access: {
        /** Origin only: the path may carry an access key. */
        rpcUrl: string | null
        contractAddress: string | null
        chainId: number | null
        expectedChainId: number | null
        /** Name of the ISBE network the chain id belongs to (isbe-networks.ts), or null. */
        network: string | null
        /** Fixed in .env. On a known network the registry is the network's, not editable either. */
        locked: { rpcUrl: boolean; contractAddress: boolean; chainId: boolean }
        validatedAt: string | null
    }
    key: Omit<StampKey, 'origin'> & { balanceWei: string | null; balance: string | null }
    organisation: { entityDid: string; controllerAddress: string; controllerBalance: string | null } | null
    serviceDid: ServiceDidView | null
    /** Active Service DIDs of the key, when it has several and none is chosen. */
    candidates: ServiceDidView[]
    registration: (ExternalTransactionView & { label: string; expiresAt: number }) | null
    funding: (ExternalTransactionView & { amount: string }) | null
    costPerDocument: string | null
    connectError: string | null
}

/** The Service DID's public endpoint, on-chain and as the settings page wants it. */
export interface ServiceIdentityStatus {
    serviceDid: ServiceDidView | null
    /** Organisation account that signs the update, as last entered in the assistant. */
    controllerAddress: string | null
    /** Address entered in the settings page; null until the entity gives one. */
    publicUrl: string | null
    /** What getServiceDocument returns now; null when it could not be read. */
    onChainDocument: string | null
    /** Evidence endpoint the on-chain document declares, or null. */
    onChainEndpoint: string | null
    /** The on-chain endpoint is the configured public address. */
    published: boolean
    /** Document an update would store, or null when there is nothing to update. */
    proposedDocument: string | null
    /** Why an update cannot be prepared, when it cannot. */
    problem: string | null
    update: (ExternalTransactionView & { endpoint: string; document: string }) | null
}

interface Probe {
    provider: JsonRpcProvider
    chainId: number
}

/** The origin of a URL, for display: its path or query may carry an access key. */
function displayUrl(url: string | null): string | null {
    if (url === null) return null
    try {
        const parsed = new URL(url)
        const hidden = parsed.pathname.length > 1 || parsed.search !== '' || parsed.username !== ''
        return `${parsed.origin}${hidden ? '/…' : ''}`
    } catch {
        return '(invalid)'
    }
}

function nowIso(): string {
    return new Date().toISOString()
}

function isNonceTooLow(error: unknown): boolean {
    return isError(error, 'NONCE_EXPIRED') || /nonce too low|NONCE_TOO_LOW/i.test(String((error as Error)?.message))
}

function isAlreadyKnown(error: unknown): boolean {
    return /already known|known transaction/i.test(String((error as Error)?.message))
}

/**
 * The setup assistant behind /setup: everything between `docker compose up` and the
 * first registration, persisted step by step in the data volume so it can be resumed
 * after a restart and repeated without side effects.
 *
 * 1. ISBE access: RPC URL and evidence registry, checked against the chain.
 * 2. Stamp key: created on first start, never replaced.
 * 3. Service DID: Stamp prepares the registration in the Service DID Registry;
 *    the organisation's controller signs it outside Stamp (did-gen sign-tx) and the
 *    assistant broadcasts it. The organisation's key never reaches Stamp.
 * 4. Discovery: the existing connectLedger chooses, validates and remembers it.
 * 5. Readiness: Stamp's balance. The active Service DID is the authorisation: the entity
 *    needs no role.
 * With an authorised account (role method, chosen in the assistant or fixed by
 * REGISTRATION_MODE=role) steps 3 and 4 do not apply: Stamp's own account must hold
 * HASH_TIMESTAMP_ROLE in the evidence proxy, and records are attributed to it.
 * Only when all of it holds is the ledger handed to Stamp (onReady).
 */
export class SetupWizard {
    private readonly store: FileSetupStateStore
    private readonly selections: FileServiceDidSelectionStore
    private readonly queue = new SerialQueue()
    private key: StampKey | null = null
    /** Settings the open ledger was connected with; null while closed. */
    private connectedWith: string | null = null
    private last: { status: SetupStatus; checkedAt: string } | null = null
    /** When each organisation transaction was seen confirmed, for CONFIRMATION_GRACE_MS. */
    private readonly confirmedAt = new Map<'registration' | 'funding' | 'serviceDocument', number>()
    /** Registry reader for the access it was built with. */
    private reader: { key: string; reader: EvidenceRegistryReader } | null = null
    /** Chain id of the saved access, as last seen; null until the access is configured. */
    private knownChainId: number | null = null

    constructor(private readonly options: SetupWizardOptions) {
        this.store = new FileSetupStateStore(join(options.dataDir, 'setup.json'))
        this.selections = new FileServiceDidSelectionStore(join(options.dataDir, 'service-did.json'))
    }

    /** At startup: creates the Stamp key if missing, never replacing one. */
    async start(): Promise<void> {
        this.key = await ensureStampKey(this.options.keyFiles)
        this.options.log.info({ address: this.key.address, origin: this.key.origin }, 'Stamp key')
        const state = await this.store.read()
        const access = this.access(state)
        if (access.rpcUrl !== null) this.options.addSecret(access.rpcUrl)
        this.knownChainId = access.expectedChainId
    }

    /**
     * Chain id of the configured ISBE network, without a chain call: what decides the
     * network's verification portal. Null until the access is configured.
     */
    chainId(): number | null {
        return this.knownChainId
    }

    /** The registration method in use, from .env or the saved state: no chain call. */
    async registrationMode(): Promise<RegistrationMode> {
        return this.modeOf(await this.store.read())
    }

    /** Re-runs every check; opens or closes the ledger accordingly. */
    status(): Promise<SetupStatus> {
        return this.queue.run(() => this.evaluate())
    }

    /**
     * Saves the RPC URL: the only thing the assistant asks. The network is the one the RPC
     * serves (ISBE PRE or PRO), and with it the evidence registry.
     */
    saveAccess(input: { rpcUrl?: unknown }): Promise<SetupStatus> {
        return this.queue.run(async () => {
            const state = await this.store.read()
            const { overrides } = this.options
            // Not sent again: the page never receives the saved URL, which may carry a key.
            const rpcUrl = overrides.rpcUrl ?? (input.rpcUrl === undefined && state.access !== null ? state.access.rpcUrl : this.requireUrl(input.rpcUrl))
            // Only .env fixes the network: a new RPC URL may move the instance from PRE to PRO.
            const expected = overrides.chainId ?? null
            this.options.addSecret(rpcUrl)
            const probe = await this.probe(rpcUrl, expected)
            const contractAddress = this.registryAddress(probe.chainId)
            const problem = await this.networkProblem(probe.provider, contractAddress, this.modeOf(state))
            if (problem !== null) throw new SetupInputError(problem)
            const changed = state.access === null || state.access.rpcUrl !== rpcUrl || getAddress(state.access.contractAddress) !== getAddress(contractAddress) || state.access.chainId !== probe.chainId
            const access: AccessSettings = { rpcUrl, contractAddress: getAddress(contractAddress), chainId: probe.chainId, validatedAt: nowIso() }
            await this.store.save({ ...state, access, ...(changed ? { completedAt: null } : {}) })
            this.knownChainId = probe.chainId
            if (changed) this.close()
            return this.evaluate()
        })
    }

    /**
     * Prepares the transaction that registers the Stamp key as a Service DID of the
     * entity, for its controller to sign. Refused while the key already has an active
     * Service DID or a registration is on its way, so a key never gets two by accident.
     */
    prepareRegistration(input: { entityDid?: unknown; controllerAddress?: unknown; label?: unknown; validityDays?: unknown }): Promise<SetupStatus> {
        return this.queue.run(async () => {
            const { provider, chainId } = await this.connectedProbe(await this.store.read())
            const state = await this.follow(provider, await this.store.read())
            this.requireServiceDidMode(state)
            const key = this.stampKey()
            if (state.registration !== null && state.registration.transactionHash !== null && state.registration.failure === null) {
                throw new SetupInputError('Ya se envió un registro: espera a que la red lo confirme')
            }
            if ((await this.activeServiceDids(provider, key.address)).length > 0) {
                throw new SetupInputError('La clave de Stamp ya tiene un Service DID activo: no hace falta otro registro')
            }
            let entity
            try {
                entity = parseIsbeDid(String(input.entityDid ?? '').trim())
            } catch (error) {
                throw new SetupInputError(error instanceof InvalidDidError ? 'El DID de la entidad debe tener la forma did:isbe:uc:z…' : String(error))
            }
            const controller = this.requireAddress(input.controllerAddress, 'La cuenta controladora')
            const label = String(input.label ?? 'isbe-stamp').trim()
            if (label === '' || label.length > 64) throw new SetupInputError('La etiqueta debe tener entre 1 y 64 caracteres')
            const days = Number(input.validityDays ?? 365)
            if (!Number.isInteger(days) || days < 0 || days > 3650) throw new SetupInputError('La validez debe ser un número de días entre 0 (no caduca) y 3650')

            const registry = new Contract(DID_REGISTRY_ADDRESS, REGISTRATION_ABI, provider)
            const { baseDocument } = (await registry.getFunction('getDidDocument').staticCall(entity.bytes32)) as { baseDocument: string }
            if (baseDocument === '') throw new SetupInputError(`${entity.text} no está registrado en esta red`)

            const expiresAt = days === 0 ? 0 : Math.floor(Date.now() / 1000) + days * DAY_SECONDS
            const data = registry.interface.encodeFunctionData('registerServiceDid', [entity.bytes32, key.publicKey, SECP256K1, id(label), expiresAt])
            let gas: bigint
            try {
                gas = await provider.estimateGas({ from: controller, to: DID_REGISTRY_ADDRESS, data })
            } catch (error) {
                throw new SetupInputError(`El registro de Service DIDs rechazaría esta operación: ${this.registryRevert(error, controller, entity.text)}`)
            }
            const unsignedTransaction: UnsignedTransaction = {
                from: controller,
                to: DID_REGISTRY_ADDRESS,
                data,
                value: '0x0',
                gasLimit: toBeHex((gas * GAS_MARGIN_PERCENT) / 100n),
                gasPrice: toBeHex(await this.gasPrice(provider)),
                chainId: toBeHex(chainId),
                nonce: toBeHex(await provider.getTransactionCount(controller, 'pending')),
            }
            await this.store.save({
                ...state,
                organisation: { entityDid: entity.text, controllerAddress: controller },
                registration: { ...this.prepared(unsignedTransaction), label, expiresAt, keyAddress: key.address },
            })
            this.options.log.info({ entity: entity.text, controller }, 'Service DID registration prepared')
            return this.evaluate()
        })
    }

    submitRegistration(signed: unknown): Promise<SetupStatus> {
        return this.queue.run(async () => {
            const read = await this.store.read()
            if (read.registration === null) throw new SetupInputError('No hay ningún registro preparado')
            const { provider } = await this.connectedProbe(read)
            const state = await this.follow(provider, read)
            if (state.registration === null) throw new SetupInputError('No hay ningún registro preparado')
            const registration = await this.send(provider, state.registration, signed)
            await this.store.save({ ...state, registration: { ...state.registration, ...registration } })
            await this.waitBriefly(provider, registration.transactionHash)
            return this.evaluate()
        })
    }

    /** Discards a registration that was not sent, or that failed. */
    cancelRegistration(): Promise<SetupStatus> {
        return this.queue.run(async () => {
            const state = await this.store.read()
            if (state.registration?.transactionHash != null && state.registration.failure === null) {
                throw new SetupInputError('El registro ya se envió: no se puede descartar')
            }
            await this.store.save({ ...state, registration: null })
            return this.evaluate()
        })
    }

    /** When the key has several active Service DIDs: the one Stamp signs as. */
    chooseServiceDid(value: unknown): Promise<SetupStatus> {
        return this.queue.run(async () => {
            const state = await this.store.read()
            this.requireServiceDidMode(state)
            const { provider } = await this.connectedProbe(state)
            const chosen = String(value ?? '').toLowerCase()
            const active = await this.activeServiceDids(provider, this.stampKey().address)
            if (!active.includes(chosen)) throw new SetupInputError('Ese no es un Service DID activo de la clave de Stamp')
            await this.store.save({ ...state, serviceDid: chosen, completedAt: null })
            this.close()
            return this.evaluate()
        })
    }

    /** Prepares a transfer of native tokens from an organisation account to Stamp. */
    prepareFunding(input: { from?: unknown; amount?: unknown }): Promise<SetupStatus> {
        return this.queue.run(async () => {
            const { provider, chainId } = await this.connectedProbe(await this.store.read())
            const state = await this.follow(provider, await this.store.read())
            if (state.funding !== null && state.funding.transactionHash !== null && state.funding.failure === null) {
                throw new SetupInputError('Ya se envió una transferencia: espera a que la red la confirme')
            }
            const from = this.requireAddress(input.from, 'La cuenta que envía el saldo')
            let valueWei: bigint
            try {
                valueWei = parseEther(String(input.amount ?? '').trim())
            } catch {
                throw new SetupInputError('La cantidad debe ser un número de tokens, por ejemplo 0.01')
            }
            if (valueWei <= 0n) throw new SetupInputError('La cantidad debe ser mayor que cero')
            const gasPrice = await this.gasPrice(provider)
            const available = await provider.getBalance(from)
            if (available < valueWei + gasPrice * 21_000n) {
                throw new SetupInputError(`${from} tiene ${formatEther(available)} tokens: no basta para la transferencia y su comisión`)
            }
            const unsignedTransaction = transferTransaction({
                from,
                to: this.stampKey().address,
                valueWei,
                gasPrice,
                chainId,
                nonce: await provider.getTransactionCount(from, 'pending'),
            })
            await this.store.save({ ...state, funding: this.prepared(unsignedTransaction) })
            return this.evaluate()
        })
    }

    submitFunding(signed: unknown): Promise<SetupStatus> {
        return this.queue.run(async () => {
            const read = await this.store.read()
            if (read.funding === null) throw new SetupInputError('No hay ninguna transferencia preparada')
            const { provider } = await this.connectedProbe(read)
            const state = await this.follow(provider, read)
            if (state.funding === null) throw new SetupInputError('No hay ninguna transferencia preparada')
            const funding = await this.send(provider, state.funding, signed)
            await this.store.save({ ...state, funding: { ...state.funding, ...funding } })
            await this.waitBriefly(provider, funding.transactionHash)
            return this.evaluate()
        })
    }

    cancelFunding(): Promise<SetupStatus> {
        return this.queue.run(async () => {
            const state = await this.store.read()
            await this.store.save({ ...state, funding: null })
            return this.evaluate()
        })
    }

    /**
     * Chooses how Stamp is authorised: through a Service DID of the entity, or with
     * HASH_TIMESTAMP_ROLE granted to its own account. Saved in the data volume, so it holds
     * across restarts. A change closes the ledger at once and every check runs again for the
     * new method: nothing checked for the other one is reused, and registrations stay stopped
     * until the new method validates. Records already registered keep their attribution.
     */
    setRegistrationMode(value: unknown): Promise<SetupStatus> {
        return this.queue.run(async () => {
            const mode = Object.values(REGISTRATION_MODE).find((candidate) => candidate === value)
            if (mode === undefined) throw new SetupInputError('El método de autorización debe ser service-did o role')
            const fixed = this.options.fixedRegistrationMode
            if (fixed !== undefined && fixed !== mode) {
                throw new SetupInputError(`El método de autorización está fijado en .env (${fixed}): cámbialo allí y reinicia el servicio`)
            }
            const state = await this.store.read()
            if (state.registrationMode === mode && this.modeOf(state) === mode) return this.evaluate()
            const previous = this.modeOf(state)
            await this.store.save({ ...state, registrationMode: mode, ...(previous === mode ? {} : { completedAt: null }) })
            if (previous !== mode) {
                this.close()
                this.options.log.info({ from: previous, to: mode }, 'Registration method changed')
            }
            return this.evaluate()
        })
    }

    // ---------- service document: the public endpoint in the Service DID ----------

    /** The public endpoint declared on-chain against the one configured, and any update on its way. */
    serviceIdentity(): Promise<ServiceIdentityStatus> {
        return this.queue.run(async () => {
            const state = await this.store.read()
            // An account with the role has no Service DID: nothing to look up nor declare.
            if (this.modeOf(state) === REGISTRATION_MODE.ROLE) {
                return { ...this.emptyIdentity(state), problem: 'Con una cuenta autorizada (ROLE) no hay Service DID: las evidencias se atribuyen a la cuenta del servicio' }
            }
            const { provider, chainId } = await this.connectedProbe(state)
            return this.identity(provider, chainId, await this.follow(provider, state))
        })
    }

    /**
     * Prepares updateServiceDocument for the organisation's controller to sign: the current
     * document with only the evidence endpoint set to the configured public address. The
     * organisation's key never reaches Stamp.
     */
    prepareServiceDocument(input: { controllerAddress?: unknown }): Promise<ServiceIdentityStatus> {
        return this.queue.run(async () => {
            const { provider, chainId } = await this.connectedProbe(await this.store.read())
            const state = await this.follow(provider, await this.store.read())
            this.requireServiceDidMode(state)
            if (state.serviceDocument !== null && state.serviceDocument.transactionHash !== null && state.serviceDocument.failure === null) {
                throw new SetupInputError('Ya se envió una actualización: espera a que la red la confirme')
            }
            const current = await this.identity(provider, chainId, state)
            if (current.serviceDid === null) throw new SetupInputError('Stamp todavía no tiene un Service DID activo: completa /setup')
            if (current.publicUrl === null) throw new SetupInputError('Indica primero la URL pública de Stamp')
            if (current.problem !== null) throw new SetupInputError(current.problem)
            if (current.proposedDocument === null || current.onChainDocument === null) throw new SetupInputError('El Service DID ya declara esa URL pública: no hay nada que actualizar')
            const controller = this.requireAddress(input.controllerAddress ?? state.organisation?.controllerAddress, 'La cuenta controladora')

            const registry = new Contract(DID_REGISTRY_ADDRESS, REGISTRATION_ABI, provider)
            const data = registry.interface.encodeFunctionData('updateServiceDocument', [current.serviceDid.bytes32, current.proposedDocument])
            let gas: bigint
            try {
                gas = await provider.estimateGas({ from: controller, to: DID_REGISTRY_ADDRESS, data })
            } catch (error) {
                throw new SetupInputError(`El registro de Service DIDs rechazaría esta operación: ${this.registryRevert(error, controller, current.serviceDid.entityDid)}`)
            }
            const unsignedTransaction: UnsignedTransaction = {
                from: controller,
                to: DID_REGISTRY_ADDRESS,
                data,
                value: '0x0',
                gasLimit: toBeHex((gas * GAS_MARGIN_PERCENT) / 100n),
                gasPrice: toBeHex(await this.gasPrice(provider)),
                chainId: toBeHex(chainId),
                nonce: toBeHex(await provider.getTransactionCount(controller, 'pending')),
            }
            const serviceDocument: ServiceDocumentUpdate = {
                ...this.prepared(unsignedTransaction),
                serviceDid: current.serviceDid.bytes32,
                endpoint: current.publicUrl,
                document: current.proposedDocument,
                previousDocumentHash: keccak256(toUtf8Bytes(current.onChainDocument)),
            }
            await this.store.save({ ...state, serviceDocument })
            this.options.log.info({ serviceDid: current.serviceDid.text ?? current.serviceDid.bytes32, endpoint: current.publicUrl, controller }, 'Service document update prepared')
            return this.identity(provider, chainId, { ...state, serviceDocument })
        })
    }

    /**
     * Broadcasts the signed update, unless the on-chain document changed since it was
     * prepared: sending it then would overwrite whatever someone else wrote in between.
     */
    submitServiceDocument(signed: unknown): Promise<ServiceIdentityStatus> {
        return this.queue.run(async () => {
            const read = await this.store.read()
            if (read.serviceDocument === null) throw new SetupInputError('No hay ninguna actualización preparada')
            const { provider, chainId } = await this.connectedProbe(read)
            const state = await this.follow(provider, read)
            const pending = state.serviceDocument
            if (pending === null) throw new SetupInputError('No hay ninguna actualización preparada')
            if (pending.transactionHash === null) {
                const registry = new Contract(DID_REGISTRY_ADDRESS, REGISTRATION_ABI, provider)
                const onChain = (await registry.getFunction('getServiceDocument').staticCall(pending.serviceDid)) as string
                if (keccak256(toUtf8Bytes(onChain)) !== pending.previousDocumentHash) {
                    throw new SetupInputError('El documento del Service DID cambió desde que se preparó la actualización: descártala y prepárala de nuevo')
                }
            }
            const sent = await this.send(provider, pending, signed)
            const next = { ...state, serviceDocument: { ...pending, ...sent } }
            await this.store.save(next)
            await this.waitBriefly(provider, sent.transactionHash)
            return this.identity(provider, chainId, await this.follow(provider, await this.store.read()))
        })
    }

    /** Discards an update that was not sent, or that failed. */
    cancelServiceDocument(): Promise<ServiceIdentityStatus> {
        return this.queue.run(async () => {
            const state = await this.store.read()
            if (state.serviceDocument?.transactionHash != null && state.serviceDocument.failure === null) {
                throw new SetupInputError('La actualización ya se envió: no se puede descartar')
            }
            const next = { ...state, serviceDocument: null }
            await this.store.save(next)
            const { provider, chainId } = await this.connectedProbe(next)
            return this.identity(provider, chainId, next)
        })
    }

    private emptyIdentity(state: SetupState): ServiceIdentityStatus {
        return {
            serviceDid: null,
            controllerAddress: state.organisation?.controllerAddress ?? null,
            publicUrl: this.options.publicBaseUrl(),
            onChainDocument: null,
            onChainEndpoint: null,
            published: false,
            proposedDocument: null,
            problem: null,
            update:
                state.serviceDocument === null
                    ? null
                    : { ...this.view(state.serviceDocument), endpoint: state.serviceDocument.endpoint, document: state.serviceDocument.document },
        }
    }

    private async identity(provider: JsonRpcProvider, chainId: number, state: SetupState): Promise<ServiceIdentityStatus> {
        const status = this.emptyIdentity(state)
        const { publicUrl } = status
        const registry = new Contract(DID_REGISTRY_ADDRESS, REGISTRATION_ABI, provider)
        const chosen = await this.currentServiceDid(provider, chainId, state)
        if (chosen === null) return status
        status.serviceDid = await this.describeServiceDid(registry, chosen)
        let document: string
        try {
            document = (await registry.getFunction('getServiceDocument').staticCall(chosen)) as string
        } catch (error) {
            status.problem = isCallException(error)
                ? 'El registro de Service DIDs de esta red no guarda documentos de servicio (getServiceDocument): necesita una actualización'
                : `No se pudo leer el documento del Service DID: ${describeRevert(error)}`
            return status
        }
        status.onChainDocument = document
        status.onChainEndpoint = evidenceEndpointOf(document)
        status.published = publicUrl !== null && status.onChainEndpoint === publicUrl
        if (publicUrl === null || status.published) return status
        try {
            status.proposedDocument = withEvidenceEndpoint(document, publicUrl)
        } catch (error) {
            if (!(error instanceof ServiceDocumentError)) throw error
            status.problem = error.message
        }
        return status
    }

    /** The Service DID Stamp signs as, chosen exactly as the status check chooses it. */
    private async currentServiceDid(provider: JsonRpcProvider, chainId: number, state: SetupState): Promise<string | null> {
        const key = this.stampKey()
        const explicit = this.options.overrides.serviceDid?.bytes32 ?? state.serviceDid
        const remembered = await this.selections.find({ chainId, registry: DID_REGISTRY_ADDRESS, wallet: key.address })
        const configured = explicit ?? remembered?.serviceDid ?? null
        if (configured !== null) return configured.toLowerCase()
        const active = await this.activeServiceDids(provider, key.address)
        return active.length === 1 ? (active[0] ?? null) : null
    }

    // ---------- evaluation ----------

    /**
     * The last evaluated status, without asking the chain again: for the connection badge
     * every page shows. Null until the first evaluation.
     */
    lastStatus(): { status: SetupStatus; checkedAt: string } | null {
        return this.last
    }

    /**
     * Read-only access to the evidence registry with the saved ISBE access: verifying needs
     * no key, no Service DID and no permission, so it works before the setup is complete.
     */
    registryReader(): Promise<EvidenceRegistryReader> {
        return this.queue.run(async () => {
            const access = this.access(await this.store.read())
            if (access.rpcUrl === null || access.contractAddress === null) throw new SetupInputError('Configura primero la conexión con ISBE')
            const key = JSON.stringify([access.rpcUrl, access.contractAddress, access.expectedChainId])
            if (this.reader?.key !== key) {
                const { provider } = await this.probe(access.rpcUrl, access.expectedChainId)
                this.reader = { key, reader: new EvidenceRegistryContractReader(provider, access.contractAddress, this.didNetwork(access.expectedChainId)) }
            }
            return this.reader.reader
        })
    }

    private async evaluate(): Promise<SetupStatus> {
        const status = await this.evaluateNow()
        this.last = { status, checkedAt: nowIso() }
        return status
    }

    private async evaluateNow(): Promise<SetupStatus> {
        let state = await this.store.read()
        const key = this.stampKey()
        const access = this.access(state)
        const checks: SetupCheck[] = []
        const mode = this.modeOf(state)
        const status: SetupStatus = {
            mode,
            modeSource: this.options.fixedRegistrationMode !== undefined ? MODE_SOURCE.ENV : state.registrationMode !== null ? MODE_SOURCE.SETTINGS : MODE_SOURCE.DEFAULT,
            ready: false,
            completedAt: state.completedAt,
            checks,
            access: {
                rpcUrl: displayUrl(access.rpcUrl),
                contractAddress: access.contractAddress,
                chainId: null,
                expectedChainId: access.expectedChainId,
                network: isbeNetwork(access.expectedChainId)?.name ?? null,
                locked: {
                    rpcUrl: this.options.overrides.rpcUrl !== undefined,
                    contractAddress: this.options.overrides.contractAddress !== undefined,
                    chainId: this.options.overrides.chainId !== undefined,
                },
                validatedAt: state.access?.validatedAt ?? null,
            },
            key: { address: key.address, publicKey: key.publicKey, createdAt: key.createdAt, balanceWei: null, balance: null },
            organisation: state.organisation === null ? null : { ...state.organisation, controllerBalance: null },
            serviceDid: null,
            candidates: [],
            registration: state.registration === null ? null : { ...this.view(state.registration), label: state.registration.label, expiresAt: state.registration.expiresAt },
            funding: state.funding === null ? null : { ...this.view(state.funding), amount: formatEther(BigInt(state.funding.unsignedTransaction.value)) },
            costPerDocument: null,
            connectError: null,
        }
        const blockRest = (from: CheckId[]) => {
            for (const id of from) checks.push({ id, state: CHECK_STATE.BLOCKED, detail: '' })
            this.close()
            return status
        }
        const order = CHECKS_BY_MODE[mode]
        const after = (id: CheckId): CheckId[] => order.slice(order.indexOf(id) + 1)

        // 1. Access to ISBE: RPC, network and contract, each on its own
        if (access.rpcUrl === null || access.contractAddress === null) {
            checks.push({ id: CHECK_ID.ACCESS, state: CHECK_STATE.MISSING, detail: 'Indica la URL de acceso RPC' })
            return blockRest(after(CHECK_ID.ACCESS))
        }
        // A node that is down for a while does not undo a completed setup: the retry job
        // resubmits once it is back. Only a change of settings closes the ledger.
        const unreachable = (id: CheckId, error: unknown) => {
            checks.push({ id, state: CHECK_STATE.ERROR, detail: error instanceof Error ? error.message : String(error) })
            for (const blocked of after(id)) checks.push({ id: blocked, state: CHECK_STATE.BLOCKED, detail: '' })
            status.ready = this.connectedWith !== null
            return status
        }
        let chainId: number
        try {
            chainId = await readChainId(access.rpcUrl)
        } catch (error) {
            return unreachable(CHECK_ID.ACCESS, error)
        }
        checks.push({ id: CHECK_ID.ACCESS, state: CHECK_STATE.OK, detail: `${displayUrl(access.rpcUrl)} responde` })
        status.access.chainId = chainId
        this.knownChainId = chainId
        const network = isbeNetwork(chainId)
        status.access.network = network?.name ?? null
        if (access.expectedChainId !== null && chainId !== access.expectedChainId) {
            return unreachable(CHECK_ID.NETWORK, new Error(`El RPC sirve la red ${chainId}, no la esperada ${access.expectedChainId}: revisa que la URL es la del entorno correcto`))
        }
        const provider = createProvider(access.rpcUrl, chainId)
        try {
            if ((await provider.getCode(DID_REGISTRY_ADDRESS)) === '0x') throw new Error(`La red ${chainId} no tiene el contrato de gobernanza de ISBE en ${DID_REGISTRY_ADDRESS}: no es una red ISBE`)
        } catch (error) {
            return unreachable(CHECK_ID.NETWORK, error)
        }
        checks.push({
            id: CHECK_ID.NETWORK,
            state: CHECK_STATE.OK,
            detail: network !== null ? `${network.name} (chain id ${chainId})` : `Red ISBE ${chainId}${access.expectedChainId === null ? ' (sin chain id esperado fijado)' : ''}`,
        })
        try {
            const problem = await this.contractProblem(provider, access.contractAddress, mode)
            if (problem !== null) throw new Error(problem)
        } catch (error) {
            return unreachable(CHECK_ID.CONTRACT, error)
        }
        checks.push({ id: CHECK_ID.CONTRACT, state: CHECK_STATE.OK, detail: `Registro de evidencias EvidenceRegistry en ${access.contractAddress}` })

        // 2. Stamp key
        const balance = await provider.getBalance(key.address)
        status.key.balanceWei = balance.toString()
        status.key.balance = formatEther(balance)
        checks.push({ id: CHECK_ID.KEY, state: CHECK_STATE.OK, detail: key.address })
        if (state.organisation !== null) {
            status.organisation = { ...state.organisation, controllerBalance: formatEther(await provider.getBalance(state.organisation.controllerAddress)) }
        }

        // Transactions sent for the organisation: follow them to their end.
        state = await this.follow(provider, state)
        status.registration = state.registration === null ? null : { ...this.view(state.registration), label: state.registration.label, expiresAt: state.registration.expiresAt }
        status.funding = state.funding === null ? null : { ...this.view(state.funding), amount: formatEther(BigInt(state.funding.unsignedTransaction.value)) }

        if (mode === REGISTRATION_MODE.ROLE) return this.evaluateRole(status, state, provider, { rpcUrl: access.rpcUrl, contractAddress: access.contractAddress, chainId }, balance, blockRest, unreachable)

        // 3. Service DID
        const registry = new Contract(DID_REGISTRY_ADDRESS, REGISTRATION_ABI, provider)
        const active = await this.activeServiceDids(provider, key.address)
        const remembered = await this.selections.find({ chainId, registry: DID_REGISTRY_ADDRESS, wallet: key.address })
        const explicit = this.options.overrides.serviceDid?.bytes32 ?? state.serviceDid
        const configured = explicit ?? remembered?.serviceDid ?? null
        let chosen: string | null = null
        if (configured !== null) chosen = configured
        else if (active.length === 1) chosen = active[0] ?? null
        else if (active.length > 1) status.candidates = await Promise.all(active.map((serviceDid) => this.describeServiceDid(registry, serviceDid)))

        if (chosen === null) {
            const sent = state.registration?.transactionHash != null && state.registration.failure === null
            checks.push(
                active.length > 1
                    ? { id: CHECK_ID.SERVICE_DID, state: CHECK_STATE.MISSING, detail: `La clave de Stamp tiene ${active.length} Service DIDs activos: elige con cuál firma` }
                    : sent
                      ? { id: CHECK_ID.SERVICE_DID, state: CHECK_STATE.WAITING, detail: 'Registro enviado: esperando la confirmación de la red' }
                      : this.recentlyConfirmed('registration')
                        ? { id: CHECK_ID.SERVICE_DID, state: CHECK_STATE.WAITING, detail: 'Registro confirmado: esperando a que el nodo lo refleje' }
                        : { id: CHECK_ID.SERVICE_DID, state: CHECK_STATE.MISSING, detail: 'La clave de Stamp todavía no es un Service DID de tu entidad: regístrala' }
            )
            return blockRest(after(CHECK_ID.SERVICE_DID))
        }
        const serviceDid = await this.describeServiceDid(registry, chosen)
        status.serviceDid = serviceDid
        const isActive = (await registry.getFunction('isServiceDidActive').staticCall(chosen)) as boolean
        if (!isActive) {
            const expired = serviceDid.expiresAt !== 0 && serviceDid.expiresAt * 1000 < Date.now()
            checks.push({ id: CHECK_ID.SERVICE_DID, state: CHECK_STATE.ERROR, detail: `${serviceDid.text ?? chosen} no está activo: ${expired ? `caducó el ${new Date(serviceDid.expiresAt * 1000).toISOString().slice(0, 10)}` : 'no existe o se desactivó'}. Quien gestiona el DID de la entidad debe renovarlo o registrar uno nuevo` })
            return blockRest(after(CHECK_ID.SERVICE_DID))
        }
        checks.push({ id: CHECK_ID.SERVICE_DID, state: CHECK_STATE.OK, detail: serviceDid.text ?? chosen })

        // The contract only accepts the Service DID's current key: a rotation leaves this instance out.
        const signingKey = (await registry.getFunction('signingKeyAddressOf').staticCall(chosen)) as string
        if (getAddress(signingKey) !== getAddress(key.address)) {
            checks.push({ id: CHECK_ID.KEY_BINDING, state: CHECK_STATE.ERROR, detail: `El Service DID firma con ${getAddress(signingKey)}, no con la clave de Stamp ${key.address}: se rotó su clave o es de otra instancia` })
            return blockRest(after(CHECK_ID.KEY_BINDING))
        }
        checks.push({ id: CHECK_ID.KEY_BINDING, state: CHECK_STATE.OK, detail: `La clave de Stamp ${key.address} es la clave actual del Service DID` })
        const didNetwork = this.didNetwork(chainId)
        if (!serviceDid.entityDid.startsWith('did:isbe:') && didNetwork === undefined) {
            checks.push({ id: CHECK_ID.ENTITY, state: CHECK_STATE.MISSING, detail: `El documento DID de ${serviceDid.entityDid} no indica su id: fija DID_NETWORK (uc, uc-pre o uc-dev) en .env` })
            return blockRest(after(CHECK_ID.ENTITY))
        }
        checks.push({ id: CHECK_ID.ENTITY, state: CHECK_STATE.OK, detail: serviceDid.entityDid })

        // 4. Balance for the fees. No role: the active Service DID authorises the registration.
        const evidence = new Contract(access.contractAddress, EVIDENCE_ABI, provider)
        await this.checkBalance(status, provider, balance, () =>
            evidence.getFunction('registerEvidence').estimateGas(chosen, id(`isbe-stamp:cost:${key.address}`), ZeroHash, { from: key.address })
        )
        // 5. Connect exactly as Stamp does: discovery, validation, dry run, remembered.
        const settings = JSON.stringify([access.rpcUrl, access.contractAddress, chosen])
        // Once open, a low balance is a warning: registrations report "insufficient funds".
        const funded = checks.at(-1)?.state === CHECK_STATE.OK || this.connectedWith === settings
        if (!funded) return blockRest([CHECK_ID.REGISTRY])
        if (this.connectedWith !== settings) {
            try {
                const setup = await (this.options.connectors?.serviceDid ?? connectLedger)(
                    {
                        rpcUrl: access.rpcUrl,
                        contractAddress: access.contractAddress,
                        keystorePath: this.options.keyFiles.keystorePath,
                        keystorePasswordFile: this.options.keyFiles.passwordPath,
                        // Only an explicit choice; otherwise connectLedger remembers or discovers it.
                        ...(explicit === null ? {} : { serviceDid: parseServiceDid(explicit) }),
                        chainId,
                        ...(didNetwork === undefined ? {} : { didNetwork }),
                    },
                    this.options.dataDir
                )
                this.connectedWith = settings
                this.options.onReady(setup)
            } catch (error) {
                status.connectError = error instanceof Error ? error.message : String(error)
                checks.push({ id: CHECK_ID.REGISTRY, state: CHECK_STATE.ERROR, detail: status.connectError })
                this.close()
                return status
            }
        }
        checks.push({ id: CHECK_ID.REGISTRY, state: CHECK_STATE.OK, detail: 'El registro de evidencias acepta a Stamp (simulación)' })
        if (state.completedAt === null) {
            state = { ...state, completedAt: nowIso() }
            await this.store.save(state)
        }
        status.ready = true
        status.completedAt = state.completedAt
        return status
    }

    /** The method in use: fixed in .env, else chosen in the assistant, else Service DID. */
    private modeOf(state: SetupState): RegistrationMode {
        return this.options.fixedRegistrationMode ?? state.registrationMode ?? REGISTRATION_MODE.SERVICE_DID
    }

    private requireServiceDidMode(state: SetupState): void {
        if (this.modeOf(state) === REGISTRATION_MODE.ROLE) {
            throw new SetupInputError('El servicio está configurado con una cuenta autorizada (ROLE): no usa Service DID. Cambia el método de autorización para usarlo')
        }
    }

    /**
     * Role mode, after the key: HASH_TIMESTAMP_ROLE of Stamp's account in this evidence
     * proxy, the balance and the dry run. No Service DID nor entity DID is involved: the
     * records are attributed to the account.
     */
    private async evaluateRole(
        status: SetupStatus,
        state: SetupState,
        provider: JsonRpcProvider,
        access: { rpcUrl: string; contractAddress: string; chainId: number },
        balance: bigint,
        blockRest: (from: CheckId[]) => SetupStatus,
        unreachable: (id: CheckId, error: unknown) => SetupStatus
    ): Promise<SetupStatus> {
        const { checks } = status
        const key = this.stampKey()
        const evidence = new Contract(access.contractAddress, EVIDENCE_ABI, provider)
        // Only a role granted to the address counts in the role flow, never one inherited from
        // a DID: hasRole would also accept a role of a DID the account controls.
        let granted: boolean
        try {
            granted = await this.accountHasRole(evidence, key.address)
        } catch (error) {
            // Not knowing is not "no role": a node failure must not ask anyone for a grant.
            return unreachable(CHECK_ID.ROLE, new Error(`No se pudo consultar el permiso de la cuenta: ${describeRevert(error)}`))
        }
        checks.push(
            granted
                ? { id: CHECK_ID.ROLE, state: CHECK_STATE.OK, detail: `La cuenta ${key.address} puede registrar evidencias en ${access.contractAddress}` }
                : { id: CHECK_ID.ROLE, state: CHECK_STATE.MISSING, detail: `Pide al equipo de ISBE que conceda HASH_TIMESTAMP_ROLE a la cuenta ${key.address} en el registro de evidencias ${access.contractAddress}` }
        )
        if (!granted) return blockRest([CHECK_ID.BALANCE, CHECK_ID.REGISTRY])
        await this.checkBalance(status, provider, balance, () =>
            evidence.getFunction('registerEvidenceWithRole').estimateGas(id(`isbe-stamp:cost:${key.address}`), ZeroHash, { from: key.address })
        )
        const settings = JSON.stringify([access.rpcUrl, access.contractAddress, REGISTRATION_MODE.ROLE])
        const funded = checks.at(-1)?.state === CHECK_STATE.OK || this.connectedWith === settings
        if (!funded) return blockRest([CHECK_ID.REGISTRY])
        if (this.connectedWith !== settings) {
            try {
                const setup = await (this.options.connectors?.account ?? connectAccountLedger)({
                    rpcUrl: access.rpcUrl,
                    contractAddress: access.contractAddress,
                    keystorePath: this.options.keyFiles.keystorePath,
                    keystorePasswordFile: this.options.keyFiles.passwordPath,
                    chainId: access.chainId,
                })
                this.connectedWith = settings
                this.options.onReady(setup)
            } catch (error) {
                status.connectError = error instanceof Error ? error.message : String(error)
                checks.push({ id: CHECK_ID.REGISTRY, state: CHECK_STATE.ERROR, detail: status.connectError })
                this.close()
                return status
            }
        }
        checks.push({ id: CHECK_ID.REGISTRY, state: CHECK_STATE.OK, detail: 'El registro de evidencias acepta a Stamp (simulación)' })
        let next = state
        if (next.completedAt === null) {
            next = { ...next, completedAt: nowIso() }
            await this.store.save(next)
        }
        status.ready = true
        status.completedAt = next.completedAt
        return status
    }

    /** HASH_TIMESTAMP_ROLE granted to the address itself (getRolesByAccount), in this proxy. */
    private async accountHasRole(evidence: Contract, address: string): Promise<boolean> {
        const count = (await evidence.getFunction('getRolesByAccountCount').staticCall(address)) as bigint
        const roles = count === 0n ? [] : ((await evidence.getFunction('getRolesByAccount').staticCall(address, 0, count)) as string[])
        return roles.some((role) => role.toLowerCase() === HASH_TIMESTAMP_ROLE)
    }

    /** Balance check shared by both modes; the gas comes from a simulation of the real call. */
    private async checkBalance(status: SetupStatus, provider: JsonRpcProvider, balance: bigint, estimate: () => Promise<bigint>): Promise<void> {
        const gasPrice = await this.registrationGasPrice(provider)
        let gas: bigint
        try {
            gas = await estimate()
        } catch {
            gas = FALLBACK_REGISTRATION_GAS
        }
        const costPerDocument = gas * REGISTRATIONS_PER_DOCUMENT * gasPrice
        status.costPerDocument = formatEther(costPerDocument)
        const documents = costPerDocument === 0n ? null : balance / costPerDocument
        status.checks.push(
            balance >= costPerDocument && balance > 0n
                ? { id: CHECK_ID.BALANCE, state: CHECK_STATE.OK, detail: `${formatEther(balance)} tokens${documents === null ? '' : `: unos ${documents} documentos`}` }
                : this.recentlyConfirmed('funding')
                  ? { id: CHECK_ID.BALANCE, state: CHECK_STATE.WAITING, detail: `Transferencia confirmada: esperando a que el nodo refleje el saldo (${formatEther(balance)} tokens)` }
                  : { id: CHECK_ID.BALANCE, state: CHECK_STATE.MISSING, detail: `${formatEther(balance)} tokens: cada documento necesita unos ${formatEther(costPerDocument)}` }
        )
    }

    /** Follows sent transactions: confirmed, reverted, dropped (sent again) or replaced. */
    /**
     * Follows sent transactions, and marks as failed a prepared one whose nonce the account
     * used meanwhile: it can never be sent, so the page offers to prepare it again instead
     * of handing out the same transaction.
     */
    private async follow(provider: JsonRpcProvider, state: SetupState): Promise<SetupState> {
        let next = state
        for (const field of ['registration', 'funding', 'serviceDocument'] as const) {
            const pending = next[field]
            if (pending === null || pending.failure !== null) continue
            if (pending.transactionHash === null) {
                const { from, nonce } = pending.unsignedTransaction
                if ((await provider.getTransactionCount(from, 'latest')) <= Number(BigInt(nonce))) continue
                next = { ...next, [field]: { ...pending, failure: `${from} usó el nonce ${BigInt(nonce)} en otra transacción antes de enviar esta` } }
                await this.store.save(next)
                continue
            }
            const outcome = await this.outcome(provider, pending)
            if (outcome === 'waiting') continue
            if (outcome === 'confirmed') {
                this.options.log.info({ transaction: pending.transactionHash, kind: field }, 'Organisation transaction confirmed')
                this.confirmedAt.set(field, Date.now())
                next = { ...next, [field]: null }
            } else {
                next = { ...next, [field]: { ...pending, failure: outcome } }
            }
            await this.store.save(next)
        }
        return next
    }

    private recentlyConfirmed(field: 'registration' | 'funding' | 'serviceDocument'): boolean {
        const at = this.confirmedAt.get(field)
        return at !== undefined && Date.now() - at < CONFIRMATION_GRACE_MS
    }

    private async outcome(provider: JsonRpcProvider, pending: ExternalTransaction): Promise<'waiting' | 'confirmed' | string> {
        const hash = pending.transactionHash as string
        const receipt = await provider.getTransactionReceipt(hash)
        if (receipt !== null) return receipt.status === 1 ? 'confirmed' : 'La red revirtió la transacción'
        if ((await provider.getTransaction(hash)) !== null) return 'waiting'
        // Not in the node: dropped (node restart) or its nonce went to another transaction.
        const { from, nonce } = pending.unsignedTransaction
        if ((await provider.getTransactionCount(from, 'latest')) > Number(BigInt(nonce))) {
            return `${from} usó el nonce ${BigInt(nonce)} en otra transacción`
        }
        if (pending.signedTransaction !== null) {
            try {
                await provider.broadcastTransaction(pending.signedTransaction)
            } catch (error) {
                if (!isAlreadyKnown(error)) return `El nodo la rechazó: ${describeRevert(error)}`
            }
        }
        return 'waiting'
    }

    // ---------- helpers ----------

    private access(state: SetupState): { rpcUrl: string | null; contractAddress: string | null; expectedChainId: number | null } {
        const { overrides } = this.options
        const expectedChainId = overrides.chainId ?? state.access?.chainId ?? null
        return {
            rpcUrl: overrides.rpcUrl ?? state.access?.rpcUrl ?? null,
            // The known network's registry wins over a saved one: a new release may move it.
            contractAddress: overrides.contractAddress ?? isbeNetwork(expectedChainId)?.evidenceRegistry ?? state.access?.contractAddress ?? null,
            expectedChainId,
        }
    }

    /** The evidence registry for a chain: EVIDENCE_CONTRACT_ADDRESS, else the ISBE network's. */
    private registryAddress(chainId: number): string {
        const registry = this.options.overrides.contractAddress ?? isbeNetwork(chainId)?.evidenceRegistry
        if (registry === undefined) throw new SetupInputError('Esta URL no es de ISBE PRE ni de ISBE PRO: revisa que es la URL de acceso que creaste en el portal de ISBE')
        return registry
    }

    /** DID_NETWORK from .env, or the known network's; undefined for any other network. */
    private didNetwork(chainId: number | null): DidNetwork | undefined {
        return this.options.overrides.didNetwork ?? isbeNetwork(chainId)?.didNetwork
    }

    private async connectedProbe(state: SetupState): Promise<Probe> {
        const access = this.access(state)
        if (access.rpcUrl === null || access.contractAddress === null) throw new SetupInputError('Configura primero el acceso a ISBE')
        return this.probe(access.rpcUrl, access.expectedChainId)
    }

    private async probe(rpcUrl: string, expectedChainId: number | null): Promise<Probe> {
        const chainId = await readChainId(rpcUrl)
        if (expectedChainId !== null && chainId !== expectedChainId) {
            throw new SetupInputError(`El RPC sirve la red ${chainId}, no la esperada ${expectedChainId}`)
        }
        return { provider: createProvider(rpcUrl, chainId), chainId }
    }

    /** What makes this network or contract unusable, or null. */
    private async networkProblem(provider: JsonRpcProvider, contractAddress: string, mode: RegistrationMode): Promise<string | null> {
        if ((await provider.getCode(DID_REGISTRY_ADDRESS)) === '0x') return `Esta red no tiene el contrato de gobernanza de ISBE en ${DID_REGISTRY_ADDRESS}: revisa la URL RPC`
        return this.contractProblem(provider, contractAddress, mode)
    }

    /**
     * What makes the address unusable as the evidence registry, or null. Every view the
     * Stamp calls must answer: a HashTimestamp v1 or a draft without paging fails here,
     * not on the first verification.
     */
    private async contractProblem(provider: JsonRpcProvider, contractAddress: string, mode: RegistrationMode): Promise<string | null> {
        if ((await provider.getCode(contractAddress)) === '0x') return `No hay ningún contrato en ${contractAddress}: revisa la dirección del registro de evidencias y que es la de este entorno`
        const evidence = new Contract(contractAddress, EVIDENCE_ABI, provider)
        const missing: string[] = []
        const required = mode === REGISTRATION_MODE.ROLE ? [...REQUIRED_VIEWS, ...ACCOUNT_VIEWS] : REQUIRED_VIEWS
        for (const [name, args] of required) {
            try {
                await evidence.getFunction(name).staticCall(...args)
            } catch {
                missing.push(name)
            }
        }
        if (missing.length === required.length) return `${contractAddress} no es un registro de evidencias de ISBE (EvidenceRegistry)`
        if (missing.length > 0) return `El registro de evidencias en ${contractAddress} no es compatible con esta instancia: le faltan ${missing.join(', ')} (versión anterior del EvidenceRegistry)`
        // The role mode never looks a Service DID up.
        if (mode === REGISTRATION_MODE.ROLE) return null
        try {
            await new Contract(DID_REGISTRY_ADDRESS, REGISTRATION_ABI, provider).getFunction('serviceDidsOf').staticCall(contractAddress)
        } catch (error) {
            if (isCallException(error)) return 'El registro de Service DIDs de esta red no permite buscarlos por clave (serviceDidsOf): necesita una actualización'
            throw error
        }
        return null
    }

    private async activeServiceDids(provider: JsonRpcProvider, address: string): Promise<string[]> {
        const registry = new Contract(DID_REGISTRY_ADDRESS, REGISTRATION_ABI, provider)
        const indexed = (await registry.getFunction('serviceDidsOf').staticCall(address)) as string[]
        const active: string[] = []
        for (const serviceDid of indexed) {
            if ((await registry.getFunction('isServiceDidActive').staticCall(serviceDid)) as boolean) active.push(serviceDid.toLowerCase())
        }
        return active
    }

    private async describeServiceDid(registry: Contract, serviceDid: string): Promise<ServiceDidView> {
        const record = (await registry.getFunction('getServiceDid').staticCall(serviceDid)) as { controllerDid: string; nonce: bigint; expiresAt: bigint }
        const { baseDocument } = (await registry.getFunction('getDidDocument').staticCall(record.controllerDid)) as { baseDocument: string }
        let entityDid = record.controllerDid
        let text: string | null = null
        try {
            const documentId = (JSON.parse(baseDocument) as { id?: unknown }).id
            if (typeof documentId === 'string') {
                const entity = parseIsbeDid(documentId)
                entityDid = entity.text
                text = serviceDidText(entity, record.nonce)
            }
        } catch {
            // A document without id: shown by its bytes32.
        }
        return { bytes32: serviceDid.toLowerCase(), text, entityDid, entityBytes32: record.controllerDid, expiresAt: Number(record.expiresAt) }
    }

    /** Checks and broadcasts the signed transaction; its hash is known before it leaves. */
    private async send(provider: JsonRpcProvider, pending: ExternalTransaction, signed: unknown): Promise<Pick<ExternalTransaction, 'transactionHash' | 'signedTransaction' | 'sentAt' | 'failure'>> {
        if (pending.transactionHash !== null && pending.failure === null) throw new SetupInputError('Ya se envió')
        if (pending.failure !== null) throw new SetupInputError(`${pending.failure}: prepárala de nuevo`)
        let verified
        try {
            verified = verifySignedTransaction(String(signed ?? ''), pending.unsignedTransaction)
        } catch (error) {
            throw new SetupInputError(error instanceof Error ? error.message : String(error))
        }
        const { from, nonce } = pending.unsignedTransaction
        if ((await provider.getTransaction(verified.hash)) === null && (await provider.getTransactionCount(from, 'latest')) > Number(BigInt(nonce))) {
            throw new SetupInputError(`${from} ya usó el nonce ${BigInt(nonce)} en otra transacción: prepárala de nuevo`)
        }
        try {
            await provider.broadcastTransaction(verified.raw)
        } catch (error) {
            if (isNonceTooLow(error)) throw new SetupInputError(`${from} ya usó ese nonce: prepárala de nuevo`)
            if (!isAlreadyKnown(error)) throw new SetupInputError(`El nodo rechazó la transacción: ${describeRevert(error)}`)
        }
        this.options.log.info({ transaction: verified.hash, from }, 'Organisation transaction sent')
        return { transactionHash: verified.hash, signedTransaction: verified.raw, sentAt: nowIso(), failure: null }
    }

    /** Gives the network a moment, so the answer usually shows the transaction confirmed. */
    private async waitBriefly(provider: JsonRpcProvider, hash: string | null): Promise<void> {
        if (hash === null) return
        try {
            await provider.waitForTransaction(hash, 1, RECEIPT_WAIT_MS)
        } catch {
            // Still on its way: the status keeps following it.
        }
    }

    private prepared(unsignedTransaction: UnsignedTransaction): ExternalTransaction {
        return { unsignedTransaction, preparedAt: nowIso(), transactionHash: null, signedTransaction: null, sentAt: null, failure: null }
    }

    private view(pending: ExternalTransaction): ExternalTransactionView {
        const { unsignedTransaction, preparedAt, transactionHash, sentAt, failure } = pending
        return { unsignedTransaction, preparedAt, transactionHash, sentAt, failure }
    }

    private async gasPrice(provider: JsonRpcProvider): Promise<bigint> {
        return (await provider.getFeeData()).gasPrice ?? 0n
    }

    /**
     * What a registration pays per unit of gas. Registrations are EIP-1559 transactions, so on
     * a network with a base fee they pay that fee plus the tip, not eth_gasPrice: Besu derives
     * that one from the prices of recent transactions, and it can be hundreds of times higher,
     * which made the documents left jump between checks.
     */
    private async registrationGasPrice(provider: JsonRpcProvider): Promise<bigint> {
        const [block, fees] = await Promise.all([provider.getBlock('latest'), provider.getFeeData()])
        if (block?.baseFeePerGas != null) return block.baseFeePerGas + (fees.maxPriorityFeePerGas ?? 0n)
        return fees.gasPrice ?? 0n
    }

    private registryRevert(error: unknown, controller: string, entity: string): string {
        if (isCallException(error) && error.data !== null && error.data !== undefined) {
            const parsed = new Interface(REGISTRATION_ABI).parseError(error.data)
            if (parsed === null) return describeRevert(error)
            switch (parsed.name) {
                case 'ControllerNotAuthorized':
                    return `${controller} no es una cuenta controladora de ${entity}`
                case 'SigningKeyAlreadyInUse':
                    return 'la clave de Stamp ya es la de un Service DID de otra entidad'
                case 'SigningKeyBoundToDid':
                    return 'la clave de Stamp es la de un DID organizativo'
                case 'InvalidExpiry':
                    return 'la fecha de caducidad no es válida'
                default:
                    return parsed.name
            }
        }
        return describeRevert(error)
    }

    private stampKey(): StampKey {
        if (this.key === null) throw new Error('Setup assistant not started')
        return this.key
    }

    private close(): void {
        if (this.connectedWith === null) return
        this.connectedWith = null
        this.options.onBlocked()
    }

    private requireUrl(value: unknown): string {
        const text = String(value ?? '').trim()
        try {
            const url = new URL(text)
            if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('protocol')
        } catch {
            throw new SetupInputError('La URL RPC debe ser una dirección http(s) completa')
        }
        return text
    }

    private requireAddress(value: unknown, name: string): string {
        try {
            return getAddress(String(value ?? '').trim())
        } catch {
            throw new SetupInputError(`${name} debe ser una dirección 0x…`)
        }
    }

}
