import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { toSha256Hex } from '../../../src/domain/hash.js'
import { FileDocumentStore } from '../../../src/infrastructure/persistence/file-document-store.js'

const HASH = toSha256Hex(`0x${'a'.repeat(64)}`)

describe('FileDocumentStore', () => {
    const dirs: string[] = []
    const directory = () => {
        const dir = mkdtempSync(join(tmpdir(), 'evidence-docs-'))
        dirs.push(dir)
        return join(dir, 'documents')
    }

    afterEach(() => {
        for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
    })

    it('GIVEN a saved PDF WHEN loading it by hash THEN returns the same bytes', async () => {
        const store = new FileDocumentStore(directory())
        const pdf = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x00, 0xff])

        await store.save(HASH, pdf)

        expect(await store.load(HASH)).toEqual(pdf)
    })

    it('GIVEN an unknown hash WHEN loading THEN returns null', async () => {
        expect(await new FileDocumentStore(directory()).load(HASH)).toBeNull()
    })

    it('GIVEN a saved PDF WHEN inspecting the filesystem THEN only the owner can read it and no temp file remains', async () => {
        const dir = directory()
        await new FileDocumentStore(dir).save(HASH, new Uint8Array([1, 2, 3]))

        expect(readdirSync(dir)).toEqual([`${HASH}.pdf`])
        expect(statSync(join(dir, `${HASH}.pdf`)).mode & 0o777).toBe(0o600)
    })
})
