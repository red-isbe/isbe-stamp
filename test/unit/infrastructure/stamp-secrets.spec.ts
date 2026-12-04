import { mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SECRET_ORIGIN, ensureStampKey, ensureOperatorToken } from '../../../src/infrastructure/setup/stamp-secrets.js'

describe('Stamp secrets', () => {
    let directory: string
    let files: { keystorePath: string; passwordPath: string }

    beforeEach(() => {
        directory = mkdtempSync(join(tmpdir(), 'secrets-'))
        files = { keystorePath: join(directory, 'secrets', 'stamp.keystore.json'), passwordPath: join(directory, 'secrets', 'keystore.password') }
    })
    afterEach(() => rmSync(directory, { recursive: true, force: true }))

    it('GIVEN no key WHEN starting THEN creates one readable by Stamp only, and the next start keeps it', { timeout: 30_000 }, async () => {
        const created = await ensureStampKey(files)
        const keystore = readFileSync(files.keystorePath, 'utf8')

        const again = await ensureStampKey(files)

        expect(created.origin).toBe(SECRET_ORIGIN.CREATED)
        expect(created.publicKey).toMatch(/^0x04[0-9a-f]{128}$/)
        expect(statSync(files.keystorePath).mode & 0o777).toBe(0o600)
        expect(statSync(files.passwordPath).mode & 0o777).toBe(0o600)
        expect(again).toMatchObject({ origin: SECRET_ORIGIN.EXISTING, address: created.address })
        expect(readFileSync(files.keystorePath, 'utf8')).toBe(keystore)
    })

    it('GIVEN a password without keystore WHEN starting THEN refuses instead of creating another key', async () => {
        await ensureStampKey(files)
        rmSync(files.keystorePath)

        await expect(ensureStampKey(files)).rejects.toThrow('Only one of')
    })

    it('GIVEN a key still named as ISBE Evidence Gateway WHEN starting THEN asks to rename it instead of removing the password', async () => {
        await ensureStampKey(files)
        renameSync(files.keystorePath, join(directory, 'secrets', 'gateway.keystore.json'))

        await expect(ensureStampKey(files)).rejects.toThrow(/rename it to .*stamp\.keystore\.json/)
    })

    it('GIVEN an operator token WHEN starting THEN keeps it; without one, creates it', () => {
        const path = join(directory, 'operator.token')

        expect(ensureOperatorToken(path)).toBe(SECRET_ORIGIN.CREATED)
        const token = readFileSync(path, 'utf8')
        writeFileSync(path, token)
        expect(ensureOperatorToken(path)).toBe(SECRET_ORIGIN.EXISTING)
        expect(readFileSync(path, 'utf8')).toBe(token)
        expect(token).toMatch(/^[0-9a-f]{64}$/)
    })
})
