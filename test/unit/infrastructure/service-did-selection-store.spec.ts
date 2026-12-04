import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { FileServiceDidSelectionStore, type ServiceDidSelection } from '../../../src/infrastructure/persistence/service-did-selection-store.js'

const KEY = { chainId: 11073, registry: '0x00000000000000000000000000000000000015BE', wallet: '0x7900E021a18A3B519F083f4AE723312162e8ec09' }
const SELECTION: ServiceDidSelection = {
    ...KEY,
    serviceDid: `0x${'8f'.repeat(32)}`,
    text: 'did:isbe:svc:uc-pre:z1WbDpAk4LStSjZk6UMkK1nbKmsE:1',
    selectedAt: '2026-10-29T12:00:00.000Z',
}

describe('FileServiceDidSelectionStore', () => {
    let directory: string
    let store: FileServiceDidSelectionStore

    beforeEach(() => {
        directory = mkdtempSync(join(tmpdir(), 'selection-'))
        store = new FileServiceDidSelectionStore(join(directory, 'data', 'service-did.json'))
    })
    afterEach(() => rmSync(directory, { recursive: true, force: true }))

    it('GIVEN nothing remembered WHEN finding THEN returns null', async () => {
        expect(await store.find(KEY)).toBeNull()
    })

    it('GIVEN a saved selection WHEN finding it with any address casing THEN returns it, from a file only Stamp reads', async () => {
        await store.save(SELECTION)

        expect(await store.find({ ...KEY, wallet: KEY.wallet.toLowerCase(), registry: KEY.registry.toLowerCase() })).toEqual(SELECTION)
        expect(statSync(store.path).mode & 0o777).toBe(0o600)
    })

    it.each([
        ['another chain', { chainId: 1 }],
        ['another registry', { registry: '0x00000000000000000000000000000000000015BF' }],
        ['another key', { wallet: '0x8d04fd88f819760d3743a709b6cf895b3611e338' }],
    ])('GIVEN a selection WHEN finding for %s THEN returns null', async (_, other) => {
        await store.save(SELECTION)

        expect(await store.find({ ...KEY, ...other })).toBeNull()
    })

    it('GIVEN a selection WHEN saving another for the same key THEN replaces it and keeps the others', async () => {
        const otherChain = { ...SELECTION, chainId: 1 }
        await store.save(SELECTION)
        await store.save(otherChain)
        const replacement = { ...SELECTION, serviceDid: `0x${'aa'.repeat(32)}`, text: 'did:isbe:svc:uc-pre:z1WbDpAk4LStSjZk6UMkK1nbKmsE:2' }

        await store.save(replacement)

        expect(await store.find(KEY)).toEqual(replacement)
        expect(await store.find({ ...KEY, chainId: 1 })).toEqual(otherChain)
        expect(JSON.parse(readFileSync(store.path, 'utf8')).selections).toHaveLength(2)
    })

    it.each([
        ['not JSON', '{'],
        ['another format', JSON.stringify({ version: 2, selections: [] })],
    ])('GIVEN a file that is %s WHEN finding THEN stops instead of ignoring it', async (_, content) => {
        await store.save(SELECTION)
        writeFileSync(store.path, content)

        await expect(store.find(KEY)).rejects.toThrow(/Unreadable Service DID selection/)
    })
})
