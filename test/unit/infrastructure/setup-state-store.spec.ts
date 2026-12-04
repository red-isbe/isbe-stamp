import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EMPTY_SETUP_STATE, FileSetupStateStore, type SetupState } from '../../../src/infrastructure/persistence/setup-state-store.js'

const STATE: SetupState = {
    ...EMPTY_SETUP_STATE,
    access: { rpcUrl: 'https://rpc.example/key', contractAddress: '0x6fE001890041699EAcfea41DB10b72061ec39Aa9', chainId: 11073, validatedAt: '2026-10-29T14:00:00.000Z' },
    organisation: { entityDid: 'did:isbe:uc-pre:z1ZiSLNDfGjfs4q68rLhKUXbM33w', controllerAddress: '0xc3c3c3c3c3c3c3c3c3C3C3c3C3C3C3c3C3C3c3c3' },
}

describe('FileSetupStateStore', () => {
    let directory: string
    let store: FileSetupStateStore

    beforeEach(() => {
        directory = mkdtempSync(join(tmpdir(), 'setup-'))
        store = new FileSetupStateStore(join(directory, 'data', 'setup.json'))
    })
    afterEach(() => rmSync(directory, { recursive: true, force: true }))

    it('GIVEN a new installation WHEN reading THEN starts from an empty state', async () => {
        expect(await store.read()).toEqual(EMPTY_SETUP_STATE)
    })

    it('GIVEN a saved state WHEN reading it after a restart THEN resumes it, from a file only Stamp reads', async () => {
        await store.save(STATE)

        expect(await new FileSetupStateStore(store.path).read()).toEqual(STATE)
        expect(statSync(store.path).mode & 0o777).toBe(0o600)
    })

    it('GIVEN the role method chosen in the assistant WHEN reading after a restart THEN keeps it', async () => {
        await store.save({ ...STATE, registrationMode: 'role' })

        expect((await new FileSetupStateStore(store.path).read()).registrationMode).toBe('role')
    })

    it('GIVEN an unknown registration method WHEN reading THEN stops instead of guessing one', async () => {
        await store.save(STATE)
        writeFileSync(store.path, JSON.stringify({ ...STATE, registrationMode: 'eoa' }))

        await expect(store.read()).rejects.toThrow(/Unreadable setup state/)
    })

    it('GIVEN a damaged state WHEN reading THEN stops instead of starting over', async () => {
        await store.save(STATE)
        writeFileSync(store.path, '{"version":1,')

        await expect(store.read()).rejects.toThrow(/Unreadable setup state/)
    })
})

describe('FileSetupStateStore compatibility', () => {
    let directory: string

    beforeEach(() => {
        directory = mkdtempSync(join(tmpdir(), 'setup-compat-'))
    })
    afterEach(() => rmSync(directory, { recursive: true, force: true }))

    it('GIVEN a state written before the settings page WHEN reading THEN has no service document update and keeps the rest', async () => {
        const path = join(directory, 'setup.json')
        const { serviceDocument: _, ...previous } = STATE
        writeFileSync(path, JSON.stringify(previous))

        expect(await new FileSetupStateStore(path).read()).toEqual({ ...STATE, serviceDocument: null })
    })

    it('GIVEN a state written before the registration method could be chosen WHEN reading THEN no method is chosen (Service DID by default)', async () => {
        const path = join(directory, 'setup.json')
        const { registrationMode: _, ...previous } = STATE
        writeFileSync(path, JSON.stringify(previous))

        expect((await new FileSetupStateStore(path).read()).registrationMode).toBeNull()
    })

    it('GIVEN a registration written as ISBE Evidence Gateway WHEN reading THEN keeps it, with gatewayAddress as keyAddress', async () => {
        const path = join(directory, 'setup.json')
        const address = '0x6fE001890041699EAcfea41DB10b72061ec39Aa9'
        const registration = {
            unsignedTransaction: { from: address, to: address, data: '0x', value: '0x0', gasLimit: '0x1', gasPrice: '0x0', chainId: '0x2b41', nonce: '0x0' },
            preparedAt: '2026-10-29T14:00:00.000Z',
            transactionHash: null,
            signedTransaction: null,
            sentAt: null,
            failure: null,
            label: 'isbe-stamp',
            expiresAt: 0,
        }
        writeFileSync(path, JSON.stringify({ ...STATE, registration: { ...registration, gatewayAddress: address } }))

        expect((await new FileSetupStateStore(path).read()).registration).toEqual({ ...registration, keyAddress: address })
    })
})
