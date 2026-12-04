import { describe, expect, it } from 'vitest'
import QRCode from 'qrcode'
import type { StampContent } from '../../../src/application/ports/pdf.js'
import {
    buildAppearanceStream,
    formatUtc,
    qrRuns,
    stampAlternativeText,
    toPdfLiteral,
} from '../../../src/infrastructure/pdf/stamp-appearance.js'

const CONTENT: StampContent = {
    verificationUrl: `https://verificacion.redisbe.com/0x${'ab'.repeat(32)}`,
    transactionHash: `0x${'cd'.repeat(32)}`,
    registeredAt: new Date('2026-10-05T10:00:00.123Z'),
}

describe('stamp appearance', () => {
    it('GIVEN the stamp text WHEN rendered THEN uses the mandatory terminology and never «sello de tiempo»', () => {
        const text = stampAlternativeText(CONTENT).toLowerCase()

        expect(text).toContain('registro de evidencia')
        expect(text).not.toContain('sello de tiempo')
        expect(text).not.toContain('timestamp')
    })

    it('GIVEN the stamp text WHEN rendered THEN states existence only, includes tx, UTC block time and URL', () => {
        const text = stampAlternativeText(CONTENT)

        expect(text).toContain('No acredita la veracidad ni la validez de su contenido')
        expect(text).toContain(CONTENT.transactionHash)
        expect(text).toContain('2026-10-05 10:00:00 UTC')
        expect(text).toContain(CONTENT.verificationUrl)
    })

    it('GIVEN a date WHEN formatting THEN always renders UTC without milliseconds', () => {
        expect(formatUtc(new Date('2026-01-02T03:04:05.999Z'))).toBe('2026-01-02 03:04:05 UTC')
    })

    it('GIVEN special and accented characters WHEN encoding a PDF literal THEN escapes them for WinAnsi', () => {
        expect(toPdfLiteral('existía (a\\b)')).toBe('(exist\\355a \\(a\\\\b\\))')
        expect(() => toPdfLiteral('€uro ✓')).toThrow(/WinAnsi/)
    })

    it('GIVEN a verification URL WHEN computing QR runs THEN covers exactly every dark module', () => {
        const { modules } = QRCode.create(CONTENT.verificationUrl, { errorCorrectionLevel: 'M' })
        const dark = Array.from(modules.data).filter((bit) => bit === 1).length

        const { size, runs } = qrRuns(CONTENT.verificationUrl)

        expect(size).toBe(modules.size)
        expect(runs.reduce((total, run) => total + run.length, 0)).toBe(dark)
    })

    it('GIVEN stamp content WHEN building the appearance THEN contains one rectangle per QR run and the text', () => {
        const stream = buildAppearanceStream(CONTENT)

        // Background and border are "re f" / "re S" on one line; QR runs are "re" lines filled once.
        expect(stream.match(/ re\n/g)?.length).toBe(qrRuns(CONTENT.verificationUrl).runs.length)
        expect(stream).toContain('(Registro de evidencia - Red ISBE) Tj')
        expect(stream).toContain(`(${CONTENT.transactionHash}) Tj`)
    })
})
