import { describe, expect, it } from 'vitest'
import {
    PDFDocument,
    PDFName,
    type PDFContext,
    type PDFDict,
    type PDFPageLeaf,
} from '@cantoo/pdf-lib'
import { intersects, type Rect } from '../../../src/infrastructure/pdf/geometry.js'
import { pageOccupancy } from '../../../src/infrastructure/pdf/page-occupancy.js'

/** Builds a one-page PDF whose content stream is exactly `content`. */
async function pageWith(
    content: string,
    resources: (context: PDFContext) => PDFDict = (context) => context.obj({})
): Promise<PDFPageLeaf> {
    const doc = await PDFDocument.create()
    const page = doc.addPage([595, 842])
    const stream = doc.context.register(doc.context.stream(content))
    page.node.set(PDFName.of('Contents'), stream)
    page.node.set(PDFName.of('Resources'), resources(doc.context))
    return page.node
}

const covers = (occupied: Rect[] | null, point: { x: number; y: number }) =>
    (occupied ?? []).some((r) => point.x >= r.x1 && point.x <= r.x2 && point.y >= r.y1 && point.y <= r.y2)

describe('pageOccupancy', () => {
    it('GIVEN text placed with Tm WHEN analysing THEN covers its baseline start and a conservative width', async () => {
        const occupied = pageOccupancy(await pageWith('BT /F1 10 Tf 1 0 0 1 100 200 Tm (Hello) Tj ET'))

        expect(covers(occupied, { x: 101, y: 202 })).toBe(true)
        // 5 glyphs at 10pt: real width ~25pt, estimate is wider.
        expect(covers(occupied, { x: 130, y: 202 })).toBe(true)
        expect(covers(occupied, { x: 101, y: 400 })).toBe(false)
    })

    it('GIVEN cm scaling inside q/Q WHEN analysing THEN applies it only inside the saved state', async () => {
        const occupied = pageOccupancy(
            await pageWith('q 2 0 0 2 0 0 cm 10 10 10 10 re f Q 300 300 10 10 re f')
        )

        expect(covers(occupied, { x: 35, y: 35 })).toBe(true)
        expect(covers(occupied, { x: 305, y: 305 })).toBe(true)
        expect(covers(occupied, { x: 610, y: 610 })).toBe(false)
    })

    it('GIVEN a clipping path ended with n WHEN analysing THEN it is not counted as painted', async () => {
        const occupied = pageOccupancy(await pageWith('0 0 595 842 re W n 100 100 10 10 re f'))

        expect(covers(occupied, { x: 300, y: 500 })).toBe(false)
        expect(covers(occupied, { x: 105, y: 105 })).toBe(true)
    })

    it('GIVEN Td and T* line moves WHEN analysing THEN follows the text position', async () => {
        const occupied = pageOccupancy(await pageWith('BT /F1 10 Tf 14 TL 50 700 Td (A) Tj T* (B) Tj ET'))

        expect(covers(occupied, { x: 51, y: 702 })).toBe(true)
        expect(covers(occupied, { x: 51, y: 688 })).toBe(true)
    })

    it('GIVEN an image XObject WHEN analysing THEN covers the unit square mapped by the CTM', async () => {
        const occupied = pageOccupancy(
            await pageWith('q 100 0 0 50 200 300 cm /Im0 Do Q', (context) => {
                const image = context.register(
                    context.stream(new Uint8Array([0]), { Type: 'XObject', Subtype: 'Image', Width: 1, Height: 1 })
                )
                return context.obj({ XObject: { Im0: image } })
            })
        )

        expect(covers(occupied, { x: 250, y: 325 })).toBe(true)
        expect(covers(occupied, { x: 350, y: 325 })).toBe(false)
    })

    it('GIVEN a shading or an unknown XObject WHEN analysing THEN treats the whole page as occupied', async () => {
        const shading = pageOccupancy(await pageWith('/Sh0 sh'))
        const unknown = pageOccupancy(await pageWith('/Missing Do'))

        const page: Rect = { x1: 0, y1: 0, x2: 595, y2: 842 }
        expect(shading?.some((r) => intersects(r, page) && r.x1 === -Infinity)).toBe(true)
        expect(unknown?.some((r) => r.x1 === -Infinity)).toBe(true)
    })

    it('GIVEN a content stream that cannot be decoded WHEN analysing THEN returns null', async () => {
        const doc = await PDFDocument.create()
        const page = doc.addPage([595, 842])
        const broken = doc.context.register(doc.context.stream(new Uint8Array([1, 2, 3]), { Filter: 'FlateDecode' }))
        page.node.set(PDFName.of('Contents'), broken)

        expect(pageOccupancy(page.node)).toBeNull()
    })
})
