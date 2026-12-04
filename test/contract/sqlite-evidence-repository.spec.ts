import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { MIGRATIONS } from '../../src/infrastructure/persistence/migrations.js'
import { SqliteEvidenceRepository } from '../../src/infrastructure/persistence/sqlite-evidence-repository.js'
import { toSha256Hex } from '../../src/domain/hash.js'
import { documentFixture, evidenceRepositoryContract } from './evidence-repository.contract.js'

evidenceRepositoryContract('SqliteEvidenceRepository', () => new SqliteEvidenceRepository(':memory:'))

describe('SqliteEvidenceRepository on disk', () => {
    const dirs: string[] = []
    const dbPath = () => {
        const dir = mkdtempSync(join(tmpdir(), 'evidence-db-'))
        dirs.push(dir)
        return join(dir, 'evidence.db')
    }

    afterEach(() => {
        for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
    })

    it('GIVEN a saved document WHEN Stamp restarts THEN the record survives and the schema is current', async () => {
        const path = dbPath()
        const first = new SqliteEvidenceRepository(path)
        const document = documentFixture('doc-1', 'a', '2026-10-05T09:00:00Z')
        await first.save(document)
        first.close()

        const second = new SqliteEvidenceRepository(path)

        expect(await second.findByHash(document.original.hash)).toEqual(document)
        second.close()
        const raw = new DatabaseSync(path)
        expect(raw.prepare('PRAGMA user_version').get()).toEqual({ user_version: MIGRATIONS.length })
        raw.close()
    })

    it('GIVEN a record written before the DID was stored WHEN upgrading THEN keeps it, with unknown issuer and signer', async () => {
        const path = dbPath()
        const raw = new DatabaseSync(path)
        raw.exec(MIGRATIONS[0] as string)
        raw.exec('PRAGMA user_version = 1')
        raw.exec(`INSERT INTO evidence_documents VALUES ('old', 'old.pdf', 'unsigned', 'hash-only', 'skipped', 'hash-only-policy', '2026-10-01T00:00:00.000Z')`)
        raw.exec(`INSERT INTO registrations (document_id, kind, hash, status, transaction_hash, block_number, registered_at)
                  VALUES ('old', 'original', '0x${'a'.repeat(64)}', 'registered', '0x1', '5', '2026-10-01T00:00:00.000Z')`)
        raw.close()

        const repository = new SqliteEvidenceRepository(path)
        const document = await repository.findByHash(toSha256Hex(`0x${'a'.repeat(64)}`))
        repository.close()

        expect(document?.issuerDid).toBeNull()
        expect(document?.original.inclusion).toMatchObject({ transactionHash: '0x1', blockNumber: 5n, signer: null })
    })

    it('GIVEN a record written by a newer version of ISBE Stamp WHEN opening it THEN refuses to downgrade', () => {
        const path = dbPath()
        const raw = new DatabaseSync(path)
        raw.exec(`PRAGMA user_version = ${MIGRATIONS.length + 1}`)
        raw.close()

        expect(() => new SqliteEvidenceRepository(path)).toThrow(/refusing to downgrade/)
    })

    it('GIVEN a corrupt status in the record WHEN loading THEN fails loudly instead of returning bad data', async () => {
        const path = dbPath()
        const repository = new SqliteEvidenceRepository(path)
        const document = documentFixture('doc-1', 'a', '2026-10-05T09:00:00Z')
        await repository.save(document)
        repository.close()
        const raw = new DatabaseSync(path)
        raw.prepare("UPDATE registrations SET status = 'sealed'").run()
        raw.close()

        const reopened = new SqliteEvidenceRepository(path)

        await expect(reopened.findByHash(toSha256Hex(document.original.hash))).rejects.toThrow(/Corrupt local record/)
        reopened.close()
    })
})
