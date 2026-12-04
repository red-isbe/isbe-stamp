import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { MAX_STAMP_LOGO_BYTES, STAMP_LOGO_FORMAT, loadStampLogo } from '../../../src/infrastructure/pdf/stamp-logo.js'
import { buildPng } from '../../support/pdf-fixtures.js'

describe('loadStampLogo', () => {
    const dirs: string[] = []
    const file = (bytes: Uint8Array) => {
        const dir = mkdtempSync(join(tmpdir(), 'stamp-logo-'))
        dirs.push(dir)
        const path = join(dir, 'logo')
        writeFileSync(path, bytes)
        return path
    }

    afterEach(() => {
        for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
    })

    it('GIVEN a valid PNG WHEN loading THEN returns it with its intrinsic size', async () => {
        await expect(loadStampLogo(file(buildPng(40, 20)))).resolves.toMatchObject({
            format: STAMP_LOGO_FORMAT.PNG,
            width: 40,
            height: 20,
        })
    })

    it('GIVEN a file that does not exist WHEN loading THEN says which file and why', async () => {
        await expect(loadStampLogo('/config/missing.png')).rejects.toThrow(
            'STAMP_LOGO_FILE: /config/missing.png cannot be read (ENOENT)'
        )
    })

    it('GIVEN a file that is not an image WHEN loading THEN rejects it at startup', async () => {
        await expect(loadStampLogo(file(new TextEncoder().encode('<svg/>')))).rejects.toThrow(/is not a PNG or JPEG image/)
    })

    it('GIVEN a PNG signature with broken data WHEN loading THEN rejects it as invalid', async () => {
        const broken = buildPng(4, 4).slice(0, 20)

        await expect(loadStampLogo(file(broken))).rejects.toThrow(/is not a valid PNG image/)
    })

    it('GIVEN an image over the size limit WHEN loading THEN rejects it', async () => {
        const big = new Uint8Array(MAX_STAMP_LOGO_BYTES + 1)
        big.set(buildPng(1, 1))

        await expect(loadStampLogo(file(big))).rejects.toThrow(/is larger than/)
    })
})
