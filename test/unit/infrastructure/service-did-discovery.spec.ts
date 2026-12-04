import { describe, expect, it } from 'vitest'
import { parseServiceDid } from '../../../src/infrastructure/identity/isbe-did.js'
import { SERVICE_DID_ORIGIN, chooseServiceDid, type ServiceDidDirectory } from '../../../src/infrastructure/ledger/service-did-discovery.js'

const SIGNER = '0x7900E021a18A3B519F083f4AE723312162e8ec09'
const FIRST = `0x${'11'.repeat(32)}`
const SECOND = `0x${'22'.repeat(32)}`
const ZERO = `0x${'0'.repeat(64)}`

/** A registry where every listed Service DID has the signer's key; `active` decides which are usable. */
function directory(options: { indexed: string[] | null; active?: string[]; resolved?: string }): ServiceDidDirectory {
    const active = options.active ?? options.indexed ?? []
    return {
        serviceDidsOf: async () => options.indexed,
        serviceDidOf: async () => options.resolved ?? active.at(-1) ?? ZERO,
        isActive: async (serviceDid) => active.includes(serviceDid),
        nonceOf: async (serviceDid) => BigInt((options.indexed ?? []).indexOf(serviceDid) + 1),
    }
}

const choose = (registry: ServiceDidDirectory, overrides: Partial<Parameters<typeof chooseServiceDid>[0]> = {}) =>
    chooseServiceDid({ configured: null, persisted: null, directory: registry, signerAddress: SIGNER, ...overrides })

describe('chooseServiceDid', () => {
    it('GIVEN the key backs one active Service DID WHEN starting without SERVICE_DID THEN discovers it', async () => {
        expect(await choose(directory({ indexed: [FIRST] }))).toEqual({ serviceDid: parseServiceDid(FIRST), origin: SERVICE_DID_ORIGIN.DISCOVERED })
    })

    it('GIVEN a deactivated or expired one besides the active one WHEN discovering THEN takes the active one', async () => {
        expect((await choose(directory({ indexed: [FIRST, SECOND], active: [SECOND] }))).serviceDid.bytes32).toBe(SECOND)
    })

    it('GIVEN a remembered selection WHEN the key now backs several THEN keeps the remembered one without asking the registry', async () => {
        const persisted = { chainId: 11073, registry: '0x', wallet: SIGNER, serviceDid: FIRST, text: 'svc:1', selectedAt: 'then' }
        const unreachable: ServiceDidDirectory = {
            serviceDidsOf: async () => { throw new Error('not asked') },
            serviceDidOf: async () => { throw new Error('not asked') },
            isActive: async () => { throw new Error('not asked') },
            nonceOf: async () => { throw new Error('not asked') },
        }

        expect(await choose(unreachable, { persisted })).toEqual({ serviceDid: parseServiceDid(FIRST), origin: SERVICE_DID_ORIGIN.PERSISTED })
    })

    it('GIVEN SERVICE_DID and a different remembered one WHEN choosing THEN SERVICE_DID wins', async () => {
        const persisted = { chainId: 11073, registry: '0x', wallet: SIGNER, serviceDid: FIRST, text: 'svc:1', selectedAt: 'then' }

        const choice = await choose(directory({ indexed: [FIRST] }), { configured: parseServiceDid(SECOND), persisted })

        expect(choice).toEqual({ serviceDid: parseServiceDid(SECOND), origin: SERVICE_DID_ORIGIN.CONFIGURED })
    })

    it('GIVEN the key backs several active Service DIDs WHEN discovering THEN refuses to pick one, listing them', async () => {
        const choosing = choose(directory({ indexed: [FIRST, SECOND] }))

        await expect(choosing).rejects.toThrow(`is the key of 2 active Service DIDs: ${FIRST} (nonce 1), ${SECOND} (nonce 2). Set SERVICE_DID`)
    })

    it.each([
        ['nothing indexed', directory({ indexed: [] })],
        ['only inactive ones', directory({ indexed: [FIRST], active: [] })],
    ])('GIVEN %s for the key WHEN discovering THEN asks to register it', async (_, registry) => {
        await expect(choose(registry)).rejects.toThrow(`No active Service DID has the Stamp key ${SIGNER}`)
    })

    it('GIVEN a registry without the address index WHEN discovering THEN asks for SERVICE_DID', async () => {
        await expect(choose(directory({ indexed: null }))).rejects.toThrow(/no serviceDidsOf.*set SERVICE_DID/)
    })

    it('GIVEN an active Service DID the registry does not resolve the key to WHEN discovering THEN refuses it', async () => {
        await expect(choose(directory({ indexed: [FIRST], resolved: ZERO }))).rejects.toThrow(`resolves the Stamp key to none`)
    })
})
