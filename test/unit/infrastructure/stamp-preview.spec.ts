import { describe, expect, it } from 'vitest'
import { PDFDocument, PDFName, type PDFHexString, type PDFString } from '@cantoo/pdf-lib'
import { IncrementalPdfStamper } from '../../../src/infrastructure/pdf/incremental-pdf-stamper.js'
import { STAMP_CERTIFYING_TEXT } from '../../../src/infrastructure/pdf/stamp-appearance.js'
import { stampPreviewPdf } from '../../../src/infrastructure/pdf/stamp-preview.js'
import { STAMP_POSITION } from '../../../src/infrastructure/pdf/stamp-placement.js'

async function stampAnnotation(pdf: Uint8Array) {
    const document = await PDFDocument.load(pdf, { updateMetadata: false })
    const [page] = document.getPages()
    const annotation = page?.node.Annots()?.lookup(0)
    return { pages: document.getPageCount(), annotation: annotation as unknown as { get(name: unknown): unknown; lookup(name: unknown): unknown } }
}

describe('stampPreviewPdf', () => {
    it.each([STAMP_POSITION.BOTTOM_LEFT, STAMP_POSITION.TOP_RIGHT])('GIVEN the position %s WHEN previewing THEN stamps the sample page there with the fixed text', async (position) => {
        const pdf = await stampPreviewPdf(new IncrementalPdfStamper({ position, logo: null }), 'https://verificacion.redisbe.com/')

        const { pages, annotation } = await stampAnnotation(pdf)
        expect(pages).toBe(1)
        const contents = (annotation.lookup(PDFName.of('Contents')) as PDFHexString | PDFString).decodeText()
        for (const line of STAMP_CERTIFYING_TEXT) expect(contents).toContain(line)
        expect(contents).toContain(`https://verificacion.redisbe.com/${'0'.repeat(64)}`)
        const rect = (annotation.lookup(PDFName.of('Rect')) as { asRectangle(): { y: number } }).asRectangle()
        if (position === STAMP_POSITION.TOP_RIGHT) expect(rect.y).toBeGreaterThan(600)
        else expect(rect.y).toBeLessThan(100)
    })

    it('GIVEN a template read on every stamp WHEN it changes THEN the next stamp follows it', async () => {
        let position: (typeof STAMP_POSITION)[keyof typeof STAMP_POSITION] = STAMP_POSITION.BOTTOM_LEFT
        const stamper = new IncrementalPdfStamper(() => ({ position, logo: null }))
        const y = async () => ((await stampAnnotation(await stampPreviewPdf(stamper, 'https://v.example'))).annotation.lookup(PDFName.of('Rect')) as { asRectangle(): { y: number } }).asRectangle().y

        const before = await y()
        position = STAMP_POSITION.TOP_CENTER
        const after = await y()

        expect(before).toBeLessThan(100)
        expect(after).toBeGreaterThan(600)
    })
})
