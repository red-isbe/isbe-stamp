import { describe, expect, it } from 'vitest'
import { PDFDocument, PDFHexString, PDFName, PDFString } from '@cantoo/pdf-lib'
import type { StampContent } from '../../../src/application/ports/pdf.js'
import { UnsupportedDocumentError } from '../../../src/domain/errors.js'
import { STAMP_POLICY } from '../../../src/domain/stamp-policy.js'
import { NodeSha256Hasher } from '../../../src/infrastructure/crypto/node-sha256-hasher.js'
import { IncrementalPdfStamper } from '../../../src/infrastructure/pdf/incremental-pdf-stamper.js'
import { PdfStampMarkerReader, STAMP_NAME_PREFIX, earlierRevisions } from '../../../src/infrastructure/pdf/stamp-marker-reader.js'
import { buildPdf } from '../../support/pdf-fixtures.js'

const hasher = new NodeSha256Hasher()
const reader = new PdfStampMarkerReader()
const stamper = new IncrementalPdfStamper()

function contentFor(originalHash: string): StampContent {
    return {
        verificationUrl: `https://verificacion.redisbe.com/${originalHash}`,
        transactionHash: `0x${'cd'.repeat(32)}`,
        registeredAt: new Date('2026-10-05T10:00:00Z'),
    }
}

async function stamped(pdf: Uint8Array): Promise<Uint8Array> {
    const result = await stamper.stamp(pdf, contentFor(hasher.sha256(pdf)), STAMP_POLICY.VISUAL_STAMP)
    return result.pdf as Uint8Array
}

/** A PDF whose last page carries a /Stamp annotation named like ours, with any content. */
async function withForgedStamp(name: string, contents: string): Promise<Uint8Array> {
    const document = await PDFDocument.create({ updateMetadata: false })
    const page = document.addPage([595, 842])
    const annotation = document.context.register(
        document.context.obj({ Type: 'Annot', Subtype: 'Stamp', Rect: [10, 10, 100, 50], NM: PDFString.of(name), Contents: PDFHexString.fromText(contents) })
    )
    page.node.set(PDFName.of('Annots'), document.context.obj([annotation]))
    return document.save({ useObjectStreams: false })
}

describe('PdfStampMarkerReader', () => {
    it('GIVEN a PDF without stamps WHEN reading THEN finds no marker', async () => {
        const { markers } = await reader.read(await buildPdf({ withContent: true }))

        expect(markers).toEqual([])
    })

    it('GIVEN a PDF stamped by Stamp WHEN reading THEN reports the transaction and the original hash it claims', async () => {
        const original = await buildPdf({ withContent: true })
        const originalHash = hasher.sha256(original)

        const { markers } = await reader.read(await stamped(original))

        expect(markers).toEqual([
            {
                page: 2,
                transactionHash: `0x${'cd'.repeat(32)}`,
                verificationUrl: `https://verificacion.redisbe.com/${originalHash}`,
                referencedHash: originalHash,
            },
        ])
    })

    it('GIVEN a stamped PDF WHEN reading its revisions THEN the original is an earlier revision byte for byte', async () => {
        const original = await buildPdf({ withContent: true })

        const { earlierRevisions: revisions } = await reader.read(await stamped(original))

        expect(revisions).toContain(hasher.sha256(original))
    })

    it('GIVEN a stamped PDF changed afterwards WHEN reading THEN the registered stamped copy appears as an earlier revision', async () => {
        const copy = await stamped(await buildPdf({ withContent: true }))
        const changed = new Uint8Array([...copy, ...new TextEncoder().encode('\n% edited after stamping\n%%EOF\n')])

        const { earlierRevisions: revisions } = await reader.read(changed)

        expect(revisions).toContain(hasher.sha256(copy))
        expect(revisions).not.toContain(hasher.sha256(changed))
    })

    it('GIVEN a PDF stamped twice WHEN reading THEN reports both stamps', async () => {
        const twice = await stamped(await stamped(await buildPdf({ withContent: true })))

        const { markers } = await reader.read(twice)

        expect(markers).toHaveLength(2)
    })

    it('GIVEN a stamp-like annotation with garbage WHEN reading THEN reports it without inventing a hash or a transaction', async () => {
        const forged = await withForgedStamp(`${STAMP_NAME_PREFIX}not-a-transaction`, 'Sello ISBE\nsin enlace')

        const { markers } = await reader.read(forged)

        expect(markers).toEqual([{ page: 1, transactionHash: null, verificationUrl: null, referencedHash: null }])
    })

    it('GIVEN a /Stamp annotation of another tool WHEN reading THEN it is not taken for an ISBE stamp', async () => {
        const other = await withForgedStamp('Approved', `https://example.org/0x${'ab'.repeat(32)}`)

        const { markers } = await reader.read(other)

        expect(markers).toEqual([])
    })

    it('GIVEN a corrupt file WHEN reading THEN refuses it as unsupported', async () => {
        await expect(reader.read(new TextEncoder().encode('%PDF-1.7\nnot really a pdf'))).rejects.toBeInstanceOf(UnsupportedDocumentError)
    })
})

describe('earlierRevisions', () => {
    it('GIVEN a single revision WHEN listing THEN there is no earlier one', () => {
        expect(earlierRevisions(new TextEncoder().encode('%PDF-1.7\nbody\n%%EOF\n'))).toEqual([])
    })
})
