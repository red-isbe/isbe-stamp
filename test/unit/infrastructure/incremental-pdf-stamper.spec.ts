import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
    PDFArray,
    PDFDict,
    PDFDocument,
    PDFName,
    PDFNumber,
    PDFPageLeaf,
    PDFRawStream,
    type PDFRef,
} from '@cantoo/pdf-lib'
import { STAMP_OUTCOME, type StampContent } from '../../../src/application/ports/pdf.js'
import { UnsupportedDocumentError } from '../../../src/domain/errors.js'
import { STAMP_POLICY, type VisualStampPolicy } from '../../../src/domain/stamp-policy.js'
import { rectFromArray, type Rect } from '../../../src/infrastructure/pdf/geometry.js'
import { IncrementalPdfStamper } from '../../../src/infrastructure/pdf/incremental-pdf-stamper.js'
import { STAMP_LOGO_RESOURCE, stampSize } from '../../../src/infrastructure/pdf/stamp-appearance.js'
import { loadStampLogo } from '../../../src/infrastructure/pdf/stamp-logo.js'
import { STAMP_POSITION, type StampPosition } from '../../../src/infrastructure/pdf/stamp-placement.js'
import {
    APPROVAL_SIGNATURE,
    EXISTING_ANNOTS,
    PDFINFO_AVAILABLE,
    PDF_VERSION,
    buildPdf,
    buildPng,
    latin1,
    renderGray,
    runPdfinfo,
    type PdfFixtureOptions,
} from '../../support/pdf-fixtures.js'

const CONTENT: StampContent = {
    verificationUrl: `https://verificacion.redisbe.com/0x${'ab'.repeat(32)}`,
    transactionHash: `0x${'cd'.repeat(32)}`,
    registeredAt: new Date('2026-10-05T10:00:00Z'),
}

interface LastPage {
    node: PDFPageLeaf
    ref: PDFRef
    pageCount: number
}

async function readLastPage(pdf: Uint8Array): Promise<LastPage> {
    const doc = await PDFDocument.load(pdf, { updateMetadata: false })
    const pages: LastPage[] = []
    doc.catalog.Pages().traverse((node, ref) => {
        if (node instanceof PDFPageLeaf) pages.push({ node, ref, pageCount: 0 })
    })
    const last = pages.at(-1)!
    return { ...last, pageCount: pages.length }
}

/** Object numbers written in the increment (only visible without object streams). */
function writtenObjects(original: Uint8Array, stamped: Uint8Array): number[] {
    const increment = latin1(stamped.subarray(original.length))
    return [...increment.matchAll(/(\d+) \d+ obj/g)].map((match) => Number(match[1]))
}

function largestObjectNumber(pdf: Uint8Array): number {
    return Math.max(...[...latin1(pdf).matchAll(/(\d+) \d+ obj/g)].map((m) => Number(m[1])))
}

/** Every in-use entry of the appended classic xref table must point at "<num> <gen> obj". */
function brokenXrefEntries(original: Uint8Array, stamped: Uint8Array): string[] {
    const text = latin1(stamped)
    const section = text.slice(text.indexOf('\nxref\n', original.length) + 6, text.lastIndexOf('trailer'))
    const broken: string[] = []
    let objectNumber = 0
    for (const line of section.split(/\r?\n/)) {
        const header = /^(\d+) (\d+)$/.exec(line.trim())
        if (header) {
            objectNumber = Number(header[1])
            continue
        }
        const entry = /^(\d{10}) (\d{5}) ([nf])/.exec(line)
        if (!entry) continue
        if (entry[3] === 'n') {
            const expected = `${objectNumber} ${Number(entry[2])} obj`
            if (!text.startsWith(expected, Number(entry[1]))) broken.push(expected)
        }
        objectNumber += 1
    }
    return broken
}

const stamper = new IncrementalPdfStamper()

async function stampPdf(
    pdf: Uint8Array,
    policy: VisualStampPolicy = STAMP_POLICY.VISUAL_STAMP
): Promise<Uint8Array> {
    const result = await stamper.stamp(pdf, CONTENT, policy)
    if (result.pdf === null) throw new Error(`Not stamped: ${result.outcome}`)
    return result.pdf
}

async function stampRect(pdf: Uint8Array): Promise<Rect> {
    const annots = (await readLastPage(pdf)).node.Annots()!
    const rect = annots.lookup(annots.size() - 1, PDFDict).lookup(PDFName.of('Rect'), PDFArray)
    const values = [0, 1, 2, 3].map((index) => rect.lookup(index, PDFNumber).asNumber())
    return rectFromArray(values)!
}

describe('IncrementalPdfStamper', () => {
    const fixtures: Array<[string, PdfFixtureOptions]> = [
        ['PDF 1.4 with classic xref table', { version: PDF_VERSION.V1_4 }],
        ['PDF 1.7 with object and xref streams', { version: PDF_VERSION.V1_7 }],
        ['page with content stream', { withContent: true }],
        ['DocMDP certified (P=2)', { docMdp: 2, withContent: true }],
        ['approval signature, PDF 1.4', { version: PDF_VERSION.V1_4, approvalSignature: APPROVAL_SIGNATURE.FLAT }],
    ]

    describe.each(fixtures)('GIVEN %s', (_, options) => {
        it('WHEN stamping THEN the original bytes are an exact prefix of the result', async () => {
            const original = await buildPdf(options)

            const stamped = await stampPdf(original)

            expect(stamped.length).toBeGreaterThan(original.length)
            expect(Buffer.from(stamped.subarray(0, original.length)).equals(Buffer.from(original))).toBe(true)
        })

        it('WHEN stamping THEN keeps the page count and adds a Stamp annotation with appearance', async () => {
            const original = await buildPdf(options)

            const stamped = await stampPdf(original)

            const before = await readLastPage(original)
            const after = await readLastPage(stamped)
            expect(after.pageCount).toBe(before.pageCount)
            const annots = after.node.Annots()!
            const stamp = annots.lookup(annots.size() - 1, PDFDict)
            expect(stamp.lookup(PDFName.of('Subtype'))).toBe(PDFName.of('Stamp'))
            expect(stamp.lookup(PDFName.of('AP'), PDFDict).lookup(PDFName.of('N'))).toBeInstanceOf(PDFRawStream)
        })

        it.skipIf(!PDFINFO_AVAILABLE)('WHEN stamping THEN an independent parser (poppler) reads it without errors', async () => {
            const original = await buildPdf(options)

            const { pages, stderr } = runPdfinfo(await stampPdf(original))

            expect(stderr).toBe('')
            expect(pages).toBe(2)
        })
    })

    it('GIVEN a page with content WHEN stamping THEN every page entry except /Annots is untouched', async () => {
        const original = await buildPdf({ withContent: true })

        const stamped = await stampPdf(original)

        // Regression: the library page helpers wrap /Contents and rewrite /Resources.
        const entries = (page: PDFPageLeaf) =>
            page
                .entries()
                .filter(([key]) => key !== PDFName.of('Annots'))
                .map(([key, value]) => `${key.toString()}=${value.toString()}`)
        const before = await readLastPage(original)
        const after = await readLastPage(stamped)
        expect(entries(after.node)).toEqual(entries(before.node))
    })

    it('GIVEN a PDF 1.4 WHEN stamping THEN only the last page object is rewritten and the xref offsets are exact', async () => {
        const original = await buildPdf({ version: PDF_VERSION.V1_4, withContent: true })
        const pageNumber = (await readLastPage(original)).ref.objectNumber
        const largest = largestObjectNumber(original)

        const stamped = await stampPdf(original)

        const rewritten = writtenObjects(original, stamped).filter((n) => n <= largest)
        expect(rewritten).toEqual([pageNumber])
        expect(brokenXrefEntries(original, stamped)).toEqual([])
    })

    it('GIVEN existing inline annotations WHEN stamping THEN keeps them and appends the stamp', async () => {
        const original = await buildPdf({ existingAnnots: EXISTING_ANNOTS.INLINE })
        const previous = (await readLastPage(original)).node.Annots()!.get(0).toString()

        const annots = (await readLastPage(await stampPdf(original))).node.Annots()!

        expect(annots.size()).toBe(2)
        expect(annots.get(0).toString()).toBe(previous)
    })

    it('GIVEN an indirect /Annots array WHEN stamping THEN rewrites the array object, not the page', async () => {
        const original = await buildPdf({ version: PDF_VERSION.V1_4, existingAnnots: EXISTING_ANNOTS.INDIRECT })
        const before = await readLastPage(original)
        const arrayRef = before.node.get(PDFName.of('Annots')) as PDFRef

        const stamped = await stampPdf(original)

        const written = writtenObjects(original, stamped)
        expect(written).toContain(arrayRef.objectNumber)
        expect(written).not.toContain(before.ref.objectNumber)
        expect((await readLastPage(stamped)).node.lookup(PDFName.of('Annots'), PDFArray).size()).toBe(2)
    })

    describe('placement without covering content', () => {
        // Real extent of the fixture footer text: «Contenido original del documento» at 50,60, 12pt.
        const FOOTER_TEXT: Rect = { x1: 50, y1: 57, x2: 250, y2: 72 }
        const overlaps = (a: Rect, b: Rect) => a.x1 < b.x2 && b.x1 < a.x2 && a.y1 < b.y2 && b.y1 < a.y2

        it('GIVEN a blank last page WHEN stamping THEN uses the bottom-left margin', async () => {
            expect(await stampRect(await stampPdf(await buildPdf()))).toEqual({ x1: 24, y1: 24, x2: 324, y2: 108 })
        })

        it('GIVEN text in the footer WHEN stamping THEN the stamp does not overlap it', async () => {
            const rect = await stampRect(await stampPdf(await buildPdf({ withContent: true })))

            expect(overlaps(rect, FOOTER_TEXT)).toBe(false)
        })

        it('GIVEN an existing annotation in the footer WHEN stamping THEN the stamp does not overlap it', async () => {
            const rect = await stampRect(await stampPdf(await buildPdf({ existingAnnots: EXISTING_ANNOTS.INLINE })))

            expect(overlaps(rect, { x1: 40, y1: 40, x2: 60, y2: 60 })).toBe(false)
        })

        it('GIVEN an embedded form XObject in the footer WHEN stamping THEN the stamp does not overlap it', async () => {
            const rect = await stampRect(await stampPdf(await buildPdf({ embeddedForm: true })))

            expect(overlaps(rect, { x1: 30, y1: 30, x2: 230, y2: 130 })).toBe(false)
        })

        it.skipIf(!PDFINFO_AVAILABLE)('GIVEN text in the footer WHEN stamping THEN every painted pixel of the original is unchanged', async () => {
            const original = await buildPdf({ withContent: true })

            const before = renderGray(original, 2)
            const after = renderGray(await stampPdf(original), 2)

            expect(after.length).toBe(before.length)
            const covered = before.filter((pixel, index) => pixel < 200 && after[index] !== pixel).length
            expect(covered).toBe(0)
        })

        it('GIVEN a full last page and an unsigned PDF WHEN stamping THEN appends a final page with the stamp', async () => {
            const original = await buildPdf({ fillPage: true })

            const result = await stamper.stamp(original, CONTENT, STAMP_POLICY.VISUAL_STAMP)

            expect(result.outcome).toBe(STAMP_OUTCOME.APPENDED_PAGE)
            const stamped = result.pdf!
            expect(Buffer.from(stamped.subarray(0, original.length)).equals(Buffer.from(original))).toBe(true)
            const last = await readLastPage(stamped)
            expect(last.pageCount).toBe(3)
            expect(await stampRect(stamped)).toEqual({ x1: 24, y1: 24, x2: 324, y2: 108 })
            if (PDFINFO_AVAILABLE) expect(runPdfinfo(stamped)).toEqual({ pages: 3, stderr: '' })
        })

        it('GIVEN a full last page and a DocMDP-certified PDF WHEN stamping THEN does not stamp (adding pages is forbidden)', async () => {
            const original = await buildPdf({ fillPage: true, docMdp: 2 })

            const result = await stamper.stamp(original, CONTENT, STAMP_POLICY.VISUAL_STAMP_AS_ANNOTATION)

            expect(result).toEqual({ outcome: STAMP_OUTCOME.NO_FREE_SPACE, pdf: null })
        })
    })

    it('GIVEN the same inputs WHEN stamping twice THEN produces identical bytes (stable stamped hash)', async () => {
        const original = await buildPdf({ withContent: true })

        const first = await stampPdf(original)
        const second = await stampPdf(original)

        expect(Buffer.from(first).equals(Buffer.from(second))).toBe(true)
    })

    it('GIVEN bytes that are not a PDF WHEN stamping THEN throws UnsupportedDocumentError', async () => {
        await expect(stampPdf(new TextEncoder().encode('not a pdf'))).rejects.toBeInstanceOf(
            UnsupportedDocumentError
        )
    })

    describe('stamp template', () => {
        async function templateStamper(position: StampPosition = STAMP_POSITION.TOP_RIGHT) {
            const dir = mkdtempSync(join(tmpdir(), 'stamp-template-'))
            const path = join(dir, 'logo.png')
            writeFileSync(path, buildPng(120, 60))
            const logo = await loadStampLogo(path)
            rmSync(dir, { recursive: true, force: true })
            return new IncrementalPdfStamper({ position, logo })
        }

        async function stampWith(
            templated: IncrementalPdfStamper,
            pdf: Uint8Array,
            policy: VisualStampPolicy = STAMP_POLICY.VISUAL_STAMP_AS_ANNOTATION
        ): Promise<Uint8Array> {
            const result = await templated.stamp(pdf, CONTENT, policy)
            if (result.pdf === null) throw new Error(`Not stamped: ${result.outcome}`)
            return result.pdf
        }

        it('GIVEN a position and a logo WHEN stamping THEN places the wider stamp there, preserving the original bytes', async () => {
            const original = await buildPdf({ withContent: true })

            const stamped = await stampWith(await templateStamper(), original)

            expect(Buffer.from(stamped.subarray(0, original.length)).equals(Buffer.from(original))).toBe(true)
            const { width, height } = stampSize(true)
            expect(await stampRect(stamped)).toEqual({ x1: 571 - width, y1: 818 - height, x2: 571, y2: 818 })
        })

        it('GIVEN a logo WHEN stamping THEN the image lives in the stamp appearance, not in the page resources', async () => {
            const original = await buildPdf({ withContent: true })

            const stamped = await stampWith(await templateStamper(), original)

            const last = await readLastPage(stamped)
            const annots = last.node.Annots()!
            const appearance = annots
                .lookup(annots.size() - 1, PDFDict)
                .lookup(PDFName.of('AP'), PDFDict)
                .lookup(PDFName.of('N')) as PDFRawStream
            const logo = appearance.dict
                .lookup(PDFName.of('Resources'), PDFDict)
                .lookup(PDFName.of('XObject'), PDFDict)
                .lookup(PDFName.of(STAMP_LOGO_RESOURCE)) as PDFRawStream
            expect(logo.dict.lookup(PDFName.of('Subtype'))).toBe(PDFName.of('Image'))
            const before = await readLastPage(original)
            expect(String(last.node.get(PDFName.of('Resources')))).toBe(String(before.node.get(PDFName.of('Resources'))))
        })

        it('GIVEN a DocMDP P=3 certified PDF WHEN stamping with a logo THEN still only appends', async () => {
            const original = await buildPdf({ docMdp: 3, withContent: true })

            const stamped = await stampWith(await templateStamper(), original)

            expect(Buffer.from(stamped.subarray(0, original.length)).equals(Buffer.from(original))).toBe(true)
        })

        it.skipIf(!PDFINFO_AVAILABLE)('GIVEN a logo WHEN stamping THEN poppler reads it and no original pixel changes', async () => {
            const original = await buildPdf({ withContent: true })
            const stamped = await stampWith(await templateStamper(STAMP_POSITION.BOTTOM_RIGHT), original)

            expect(runPdfinfo(stamped)).toEqual({ pages: 2, stderr: '' })
            const before = renderGray(original, 2)
            const after = renderGray(stamped, 2)
            expect(before.filter((pixel, index) => pixel < 200 && after[index] !== pixel).length).toBe(0)
        })

        it('GIVEN a full last page and a position WHEN stamping THEN the appended page uses that position', async () => {
            const original = await buildPdf({ fillPage: true })

            const stamped = await stampWith(await templateStamper(STAMP_POSITION.TOP_LEFT), original, STAMP_POLICY.VISUAL_STAMP)

            const { width, height } = stampSize(true)
            expect(await stampRect(stamped)).toEqual({ x1: 24, y1: 818 - height, x2: 24 + width, y2: 818 })
        })
    })
})
