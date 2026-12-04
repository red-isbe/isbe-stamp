import { describe, expect, it } from 'vitest'
import type { Rect } from '../../../src/infrastructure/pdf/geometry.js'
import { STAMP_POSITION, findFreeSlot } from '../../../src/infrastructure/pdf/stamp-placement.js'

const A4: Rect = { x1: 0, y1: 0, x2: 595, y2: 842 }
const STAMP = { width: 300, height: 84 }

describe('findFreeSlot', () => {
    it('GIVEN an empty page WHEN searching THEN returns the bottom-left margin', () => {
        expect(findFreeSlot(A4, STAMP, [])).toEqual({ x1: 24, y1: 24, x2: 324, y2: 108 })
    })

    it('GIVEN content in the bottom-left corner WHEN searching THEN stays in the footer, to the right', () => {
        const slot = findFreeSlot(A4, STAMP, [{ x1: 30, y1: 30, x2: 200, y2: 90 }])

        expect(slot?.y1).toBe(24)
        expect(slot?.x1).toBeGreaterThanOrEqual(206)
    })

    it('GIVEN a full-width footer WHEN searching THEN moves up just above it, keeping the clearance', () => {
        const slot = findFreeSlot(A4, STAMP, [{ x1: 0, y1: 0, x2: 595, y2: 100 }])

        expect(slot?.y1).toBeGreaterThanOrEqual(106)
        expect(slot?.y1).toBeLessThan(112)
    })

    it('GIVEN a page with a non-zero origin WHEN searching THEN respects its visible box', () => {
        const box: Rect = { x1: 100, y1: 200, x2: 695, y2: 1042 }

        expect(findFreeSlot(box, STAMP, [])).toEqual({ x1: 124, y1: 224, x2: 424, y2: 308 })
    })

    it('GIVEN content covering the whole page WHEN searching THEN returns null', () => {
        expect(findFreeSlot(A4, STAMP, [A4])).toBeNull()
    })

    it('GIVEN a page smaller than the stamp WHEN searching THEN returns null', () => {
        expect(findFreeSlot({ x1: 0, y1: 0, x2: 200, y2: 100 }, STAMP, [])).toBeNull()
    })

    describe('preferred position', () => {
        it.each([
            [STAMP_POSITION.BOTTOM_LEFT, { x1: 24, y1: 24, x2: 324, y2: 108 }],
            [STAMP_POSITION.BOTTOM_RIGHT, { x1: 271, y1: 24, x2: 571, y2: 108 }],
            [STAMP_POSITION.BOTTOM_CENTER, { x1: 147.5, y1: 24, x2: 447.5, y2: 108 }],
            [STAMP_POSITION.TOP_LEFT, { x1: 24, y1: 734, x2: 324, y2: 818 }],
            [STAMP_POSITION.TOP_RIGHT, { x1: 271, y1: 734, x2: 571, y2: 818 }],
            [STAMP_POSITION.TOP_CENTER, { x1: 147.5, y1: 734, x2: 447.5, y2: 818 }],
        ])('GIVEN an empty page and %s WHEN searching THEN sits in that corner, inside the margin', (position, slot) => {
            expect(findFreeSlot(A4, STAMP, [], position)).toEqual(slot)
        })

        it('GIVEN bottom-right and content in that corner WHEN searching THEN stays in the footer, moving left', () => {
            const slot = findFreeSlot(A4, STAMP, [{ x1: 400, y1: 30, x2: 571, y2: 90 }], STAMP_POSITION.BOTTOM_RIGHT)

            expect(slot?.y1).toBe(24)
            expect(slot?.x2).toBeLessThanOrEqual(394)
        })

        it('GIVEN top-center and a full-width header WHEN searching THEN moves down just below it', () => {
            const slot = findFreeSlot(A4, STAMP, [{ x1: 0, y1: 742, x2: 595, y2: 842 }], STAMP_POSITION.TOP_CENTER)

            expect(slot?.y2).toBeLessThanOrEqual(736)
            expect(slot?.y2).toBeGreaterThan(730)
            expect(slot?.x1).toBe(147.5)
        })

        it('GIVEN any position and a full page WHEN searching THEN still never covers content', () => {
            for (const position of Object.values(STAMP_POSITION)) {
                expect(findFreeSlot(A4, STAMP, [A4], position)).toBeNull()
            }
        })
    })
})
