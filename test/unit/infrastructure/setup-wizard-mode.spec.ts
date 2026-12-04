import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Interface, ZeroAddress, ZeroHash, formatEther, getAddress, toBeHex } from 'ethers'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { EvidenceLedger } from '../../../src/application/ports/evidence-ledger.js'
import { REGISTRATION_MODE, type RegistrationMode } from '../../../src/infrastructure/config/env.js'
import { ISBE_NETWORKS } from '../../../src/infrastructure/config/isbe-networks.js'
import { parseIsbeDid } from '../../../src/infrastructure/identity/isbe-did.js'
import { DID_REGISTRY_ABI, DID_REGISTRY_ADDRESS, HASH_TIMESTAMP_ROLE, EVIDENCE_REGISTRY_ABI } from '../../../src/infrastructure/ledger/evidence-registry-ledger.js'
import { CHECK_ID, CHECK_STATE, MODE_SOURCE, SetupWizard, type SetupOverrides, type SetupStatus } from '../../../src/infrastructure/setup/setup-wizard.js'
import { ensureStampKey } from '../../../src/infrastructure/setup/stamp-secrets.js'

// Not an ISBE network of isbe-networks.ts: the registry is the one typed in the assistant.
const CHAIN_ID = 1337
const CONTRACT = getAddress('0x6fe001890041699eacfea41db10b72061ec39aa9')
const ENTITY = parseIsbeDid('did:isbe:uc-pre:z1ZiSLNDfGjfs4q68rLhKUXbM33w')
const SERVICE_DID = `0x${'5e'.repeat(32)}`
const EMPTY_RECORD = [ZeroAddress, 0, 0, ZeroHash]

const ABI = new Interface([
    ...EVIDENCE_REGISTRY_ABI,
    ...DID_REGISTRY_ABI,
    'function serviceDidsOf(address signingKeyAddress) view returns (bytes32[] serviceDids)',
    // Never to be used by the role check: it also accepts a role held by a DID the account controls.
    'function hasRole(bytes32 role, address account) view returns (bool)',
])

/**
 * A minimal ISBE node: EvidenceRegistry at CONTRACT and the governance diamond, answering
 * exactly what the setup assistant asks. `roles` are granted to accounts in the proxy.
 */
class FakeChain {
    readonly roles = new Map<string, string[]>()
    /** Service DIDs indexed by signing key address. */
    readonly serviceDids = new Map<string, string[]>()
    readonly calls: string[] = []
    failRoleLookup = false
    gasPrice = 0n
    priorityFee = 0n
    baseFee: bigint | null = null
    chainId = CHAIN_ID
    contract = CONTRACT
    private server: Server | null = null
    url = ''

    async start(): Promise<void> {
        this.server = createServer((request, response) => {
            let body = ''
            request.on('data', (chunk: Buffer) => (body += chunk.toString()))
            request.on('end', () => {
                const call = JSON.parse(body) as { id: number; method: string; params: unknown[] }
                const reply = (payload: object) => response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: call.id, ...payload }))
                try {
                    reply({ result: this.answer(call.method, call.params) })
                } catch (error) {
                    reply({ error: { code: 3, message: `execution reverted: ${error instanceof Error ? error.message : String(error)}`, data: '0x' } })
                }
            })
        })
        await new Promise<void>((resolve) => this.server?.listen(0, '127.0.0.1', resolve))
        this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/rpc`
    }

    async stop(): Promise<void> {
        await new Promise((resolve) => this.server?.close(resolve))
    }

    private answer(method: string, params: unknown[]): unknown {
        switch (method) {
            case 'eth_chainId':
                return toBeHex(this.chainId)
            case 'eth_getCode': {
                const address = getAddress(params[0] as string)
                return address === this.contract || address === getAddress(DID_REGISTRY_ADDRESS) ? '0x6080' : '0x'
            }
            case 'eth_getBalance':
                return toBeHex(10n ** 18n)
            case 'eth_gasPrice':
                return toBeHex(this.gasPrice)
            case 'eth_maxPriorityFeePerGas':
                return toBeHex(this.priorityFee)
            case 'eth_estimateGas':
                return toBeHex(100_000)
            case 'eth_getTransactionCount':
                return '0x0'
            case 'eth_blockNumber':
                return '0x1'
            case 'eth_getBlockByNumber':
                return {
                    hash: `0x${'11'.repeat(32)}`,
                    parentHash: ZeroHash,
                    number: '0x1',
                    timestamp: '0x1',
                    nonce: '0x0000000000000000',
                    difficulty: '0x0',
                    gasLimit: '0x1c9c380',
                    gasUsed: '0x0',
                    miner: ZeroAddress,
                    extraData: '0x',
                    transactions: [],
                    ...(this.baseFee === null ? {} : { baseFeePerGas: toBeHex(this.baseFee) }),
                }
            case 'eth_call': {
                const { to, data } = params[0] as { to: string; data: string }
                return this.call(getAddress(to), data)
            }
            default:
                throw new Error(`unexpected ${method}`)
        }
    }

    private call(to: string, data: string): string {
        const parsed = ABI.parseTransaction({ data })
        if (parsed === null) throw new Error('unknown function')
        this.calls.push(parsed.name)
        const result = (values: unknown[]) => ABI.encodeFunctionResult(parsed.name, values)
        const account = () => String(parsed.args[0]).toLowerCase()
        if (to === this.contract) {
            switch (parsed.name) {
                case 'getEvidenceRecordsCount':
                case 'getAccountEvidenceRecordsCount':
                    return result([0])
                case 'getEvidenceRecords':
                case 'getAccountEvidenceRecords':
                    return result([[], []])
                case 'existsEvidence':
                    return result([false])
                case 'getEvidenceRecord':
                case 'getEvidenceRecordByAccount':
                    return result([EMPTY_RECORD])
                case 'getRolesByAccountCount':
                    // The contract check probes the zero address: only the real lookup fails.
                    if (this.failRoleLookup && account() !== ZeroAddress) throw new Error('node failure')
                    return result([this.roles.get(account())?.length ?? 0])
                case 'getRolesByAccount':
                    return result([this.roles.get(account()) ?? []])
                case 'hasRole':
                    return result([true])
            }
        }
        if (to === getAddress(DID_REGISTRY_ADDRESS)) {
            switch (parsed.name) {
                case 'serviceDidsOf':
                    return result([this.serviceDids.get(account()) ?? []])
                case 'isServiceDidActive':
                    return result([true])
                case 'getServiceDid':
                    return result([[ENTITY.bytes32, ZeroHash, ZeroHash, ZeroHash, 0, 1, 1, false, true, 0, 0]])
                case 'getDidDocument':
                    return result([JSON.stringify({ id: ENTITY.text }), [], []])
                case 'signingKeyAddressOf':
                    return result([this.signingKey])
            }
        }
        throw new Error(`no ${parsed.name} at ${to}`)
    }

    signingKey = ZeroAddress
}

describe('SetupWizard registration method', () => {
    const chain = new FakeChain()
    let keyDirectory: string
    let keyFiles: { keystorePath: string; passwordPath: string }
    let stampAddress: string
    let dataDir: string
    let ledgerEvents: string[]
    let connected: RegistrationMode[]

    beforeAll(async () => {
        await chain.start()
        keyDirectory = mkdtempSync(join(tmpdir(), 'wizard-keys-'))
        keyFiles = { keystorePath: join(keyDirectory, 'stamp.keystore.json'), passwordPath: join(keyDirectory, 'keystore.password') }
        stampAddress = (await ensureStampKey(keyFiles)).address
    }, 60_000)
    afterAll(async () => {
        await chain.stop()
        rmSync(keyDirectory, { recursive: true, force: true })
    })
    beforeEach(() => {
        dataDir = mkdtempSync(join(tmpdir(), 'wizard-data-'))
        ledgerEvents = []
        connected = []
        chain.roles.clear()
        chain.serviceDids.clear()
        chain.calls.length = 0
        chain.failRoleLookup = false
        chain.signingKey = ZeroAddress
        chain.gasPrice = 0n
        chain.priorityFee = 0n
        chain.baseFee = null
        chain.chainId = CHAIN_ID
        chain.contract = CONTRACT
    })
    afterEach(() => rmSync(dataDir, { recursive: true, force: true }))

    // The fake chain is no ISBE network: its registry comes from .env, as on a developer's network.
    async function wizard(fixedRegistrationMode?: RegistrationMode, overrides: SetupOverrides = { contractAddress: CONTRACT }): Promise<SetupWizard> {
        const ledger = (mode: RegistrationMode) =>
            ({ issuerDid: mode === REGISTRATION_MODE.ROLE ? null : ENTITY.text, issuerAccount: mode === REGISTRATION_MODE.ROLE ? stampAddress : null }) as unknown as EvidenceLedger
        const instance = new SetupWizard({
            dataDir,
            keyFiles,
            overrides,
            fixedRegistrationMode,
            onReady: () => ledgerEvents.push('open'),
            onBlocked: () => ledgerEvents.push('closed'),
            addSecret: () => {},
            publicBaseUrl: () => null,
            log: { info: () => {} },
            connectors: {
                serviceDid: async () => {
                    connected.push(REGISTRATION_MODE.SERVICE_DID)
                    return { ledger: ledger(REGISTRATION_MODE.SERVICE_DID), description: 'service did' }
                },
                account: async () => {
                    connected.push(REGISTRATION_MODE.ROLE)
                    return { ledger: ledger(REGISTRATION_MODE.ROLE), description: 'account' }
                },
            },
        })
        await instance.start()
        return instance
    }

    const check = (status: SetupStatus, id: string) => status.checks.find((item) => item.id === id)
    const ids = (status: SetupStatus) => status.checks.map((item) => item.id)
    const withServiceDid = () => {
        chain.serviceDids.set(stampAddress.toLowerCase(), [SERVICE_DID])
        chain.signingKey = stampAddress
    }

    it('GIVEN a new installation WHEN checking THEN Service DID is the method, by default', async () => {
        const setup = await wizard()

        const status = await setup.saveAccess({ rpcUrl: chain.url })

        expect(status.mode).toBe(REGISTRATION_MODE.SERVICE_DID)
        expect(status.modeSource).toBe(MODE_SOURCE.DEFAULT)
        expect(check(status, CHECK_ID.SERVICE_DID)?.state).toBe(CHECK_STATE.MISSING)
    }, 30_000)

    it('GIVEN an active Service DID and no HASH_TIMESTAMP_ROLE anywhere WHEN checking THEN is ready, without any role check', async () => {
        withServiceDid()
        const setup = await wizard()

        const status = await setup.saveAccess({ rpcUrl: chain.url })

        expect(status.ready).toBe(true)
        expect(ids(status)).not.toContain(CHECK_ID.ROLE)
        expect(status.serviceDid?.entityDid).toBe(ENTITY.text)
        expect(connected).toEqual([REGISTRATION_MODE.SERVICE_DID])
        expect(chain.calls).not.toContain('getRolesByAccountCount')
        expect(chain.calls).not.toContain('hasRole')
    }, 30_000)

    describe.each(ISBE_NETWORKS)('on $name', (network) => {
        beforeEach(() => {
            chain.chainId = network.chainId
            chain.contract = getAddress(network.evidenceRegistry)
        })

        it('GIVEN only the RPC URL WHEN saving the access THEN detects the network and uses its evidence registry', async () => {
            withServiceDid()
            const setup = await wizard(undefined, {})

            const status = await setup.saveAccess({ rpcUrl: chain.url })

            expect(status.access.contractAddress).toBe(getAddress(network.evidenceRegistry))
            expect(status.access.network).toBe(network.name)
            expect(status.ready).toBe(true)
            expect(setup.chainId()).toBe(network.chainId)
        }, 30_000)
    })

    it('GIVEN an RPC URL of a network that is not ISBE PRE or PRO WHEN saving the access THEN refuses it', async () => {
        const setup = await wizard(undefined, {})

        await expect(setup.saveAccess({ rpcUrl: chain.url })).rejects.toMatchObject({ name: 'SetupInputError', message: expect.stringContaining('no es de ISBE PRE ni de ISBE PRO') })
        expect(setup.chainId()).toBeNull()
    }, 30_000)

    it('GIVEN EVIDENCE_CONTRACT_ADDRESS in .env WHEN saving the access on any network THEN uses it', async () => {
        withServiceDid()
        const setup = await wizard()

        const status = await setup.saveAccess({ rpcUrl: chain.url })

        expect(status.access.contractAddress).toBe(CONTRACT)
        expect(status.access.network).toBeNull()
    }, 30_000)

    it('GIVEN a base fee below eth_gasPrice WHEN checking THEN prices documents with the base fee and tip, as registrations pay', async () => {
        withServiceDid()
        chain.gasPrice = 4_000n
        chain.baseFee = 7n
        chain.priorityFee = 1n
        const setup = await wizard()

        const status = await setup.saveAccess({ rpcUrl: chain.url })

        // Two registrations (original and stamped copy) of 100 000 gas at 7 + 1 wei.
        expect(status.costPerDocument).toBe(formatEther(2n * 100_000n * 8n))
    }, 30_000)

    it('GIVEN a network without base fee WHEN checking THEN prices documents with eth_gasPrice', async () => {
        withServiceDid()
        chain.gasPrice = 1_000n
        const setup = await wizard()

        const status = await setup.saveAccess({ rpcUrl: chain.url })

        expect(status.costPerDocument).toBe(formatEther(2n * 100_000n * 1_000n))
    }, 30_000)

    it('GIVEN the role method without the role WHEN choosing it THEN asks for the role for the signing account, never reusing the Service DID result', async () => {
        withServiceDid()
        const setup = await wizard()
        expect((await setup.saveAccess({ rpcUrl: chain.url })).ready).toBe(true)

        const status = await setup.setRegistrationMode(REGISTRATION_MODE.ROLE)

        expect(status.mode).toBe(REGISTRATION_MODE.ROLE)
        expect(status.modeSource).toBe(MODE_SOURCE.SETTINGS)
        expect(status.ready).toBe(false)
        expect(status.completedAt).toBeNull()
        expect(ledgerEvents).toEqual(['open', 'closed'])
        expect(check(status, CHECK_ID.ROLE)).toMatchObject({ state: CHECK_STATE.MISSING })
        expect(check(status, CHECK_ID.ROLE)?.detail).toContain(stampAddress)
        expect(ids(status)).not.toContain(CHECK_ID.SERVICE_DID)
        expect(ids(status)).not.toContain(CHECK_ID.ENTITY)
        // The EOA-only lookup: hasRole would have said yes here (a DID role counts for it).
        expect(chain.calls).toContain('getRolesByAccountCount')
        expect(chain.calls).not.toContain('hasRole')
    }, 30_000)

    it('GIVEN the role method WHEN the role is granted to the account and checked again THEN is ready without any DID', async () => {
        const setup = await wizard()
        await setup.saveAccess({ rpcUrl: chain.url })
        expect((await setup.setRegistrationMode(REGISTRATION_MODE.ROLE)).ready).toBe(false)

        chain.roles.set(stampAddress.toLowerCase(), [`0x${'ab'.repeat(32)}`, HASH_TIMESTAMP_ROLE])
        chain.calls.length = 0
        const status = await setup.status()

        expect(status.ready).toBe(true)
        expect(status.serviceDid).toBeNull()
        expect(check(status, CHECK_ID.ROLE)?.state).toBe(CHECK_STATE.OK)
        expect(connected).toEqual([REGISTRATION_MODE.ROLE])
        expect(chain.calls).not.toContain('serviceDidsOf')
    }, 30_000)

    it('GIVEN only another role granted to the account WHEN checking THEN the role is still missing', async () => {
        const setup = await wizard()
        await setup.saveAccess({ rpcUrl: chain.url })
        chain.roles.set(stampAddress.toLowerCase(), [`0x${'ab'.repeat(32)}`])

        const status = await setup.setRegistrationMode(REGISTRATION_MODE.ROLE)

        expect(check(status, CHECK_ID.ROLE)?.state).toBe(CHECK_STATE.MISSING)
    }, 30_000)

    it('GIVEN the role lookup fails WHEN checking THEN reports an error, not a missing role', async () => {
        const setup = await wizard()
        await setup.saveAccess({ rpcUrl: chain.url })
        chain.failRoleLookup = true

        const status = await setup.setRegistrationMode(REGISTRATION_MODE.ROLE)

        expect(check(status, CHECK_ID.ROLE)?.state).toBe(CHECK_STATE.ERROR)
        expect(status.ready).toBe(false)
    }, 30_000)

    it('GIVEN the role method chosen WHEN the service restarts THEN keeps it', async () => {
        const first = await wizard()
        await first.saveAccess({ rpcUrl: chain.url })
        await first.setRegistrationMode(REGISTRATION_MODE.ROLE)

        const status = await (await wizard()).status()

        expect(status.mode).toBe(REGISTRATION_MODE.ROLE)
        expect(status.modeSource).toBe(MODE_SOURCE.SETTINGS)
    }, 30_000)

    it('GIVEN the role method WHEN going back to Service DID THEN finds and reuses the existing Service DID', async () => {
        withServiceDid()
        const setup = await wizard()
        await setup.saveAccess({ rpcUrl: chain.url })
        await setup.setRegistrationMode(REGISTRATION_MODE.ROLE)

        const status = await setup.setRegistrationMode(REGISTRATION_MODE.SERVICE_DID)

        expect(status.ready).toBe(true)
        expect(status.serviceDid?.bytes32).toBe(SERVICE_DID)
        expect(ids(status)).not.toContain(CHECK_ID.ROLE)
        expect(connected).toEqual([REGISTRATION_MODE.SERVICE_DID, REGISTRATION_MODE.SERVICE_DID])
    }, 30_000)

    it('GIVEN the role method WHEN preparing a Service DID registration THEN refuses: that method is not in use', async () => {
        const setup = await wizard()
        await setup.saveAccess({ rpcUrl: chain.url })
        await setup.setRegistrationMode(REGISTRATION_MODE.ROLE)

        await expect(setup.prepareRegistration({ entityDid: ENTITY.text, controllerAddress: stampAddress })).rejects.toMatchObject({ name: 'SetupInputError' })
        await expect(setup.chooseServiceDid(SERVICE_DID)).rejects.toMatchObject({ name: 'SetupInputError' })
    }, 30_000)

    it('GIVEN the method fixed in .env WHEN choosing another one THEN refuses and keeps the fixed one', async () => {
        const setup = await wizard(REGISTRATION_MODE.ROLE)
        await setup.saveAccess({ rpcUrl: chain.url })

        await expect(setup.setRegistrationMode(REGISTRATION_MODE.SERVICE_DID)).rejects.toThrow(/fijado en \.env/)
        const status = await setup.status()

        expect(status.mode).toBe(REGISTRATION_MODE.ROLE)
        expect(status.modeSource).toBe(MODE_SOURCE.ENV)
    }, 30_000)

    it('GIVEN an unknown method WHEN choosing it THEN refuses', async () => {
        const setup = await wizard()

        await expect(setup.setRegistrationMode('eoa')).rejects.toThrow(/service-did o role/)
    }, 30_000)
})
