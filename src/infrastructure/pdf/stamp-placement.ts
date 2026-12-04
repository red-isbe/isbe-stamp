import { expand, intersects, type Rect } from './geometry.js'

export const PLACEMENT = {
    /** Distance from the visible page edge. */
    MARGIN: 24,
    /** Minimum clearance between the stamp and any painted content. */
    CLEARANCE: 6,
    /** Scan resolution in points. */
    STEP: 6,
} as const

/** Where the client prefers the stamp. The default is the spec's: foot of the page. */
export const STAMP_POSITION = {
    BOTTOM_LEFT: 'bottom-left',
    BOTTOM_CENTER: 'bottom-center',
    BOTTOM_RIGHT: 'bottom-right',
    TOP_LEFT: 'top-left',
    TOP_CENTER: 'top-center',
    TOP_RIGHT: 'top-right',
} as const

export type StampPosition = (typeof STAMP_POSITION)[keyof typeof STAMP_POSITION]

export interface StampDimensions {
    width: number
    height: number
}

type Alignment = 'start' | 'center' | 'end'

const ALIGNMENT: Record<StampPosition, { vertical: Alignment; horizontal: Alignment }> = {
    [STAMP_POSITION.BOTTOM_LEFT]: { vertical: 'start', horizontal: 'start' },
    [STAMP_POSITION.BOTTOM_CENTER]: { vertical: 'start', horizontal: 'center' },
    [STAMP_POSITION.BOTTOM_RIGHT]: { vertical: 'start', horizontal: 'end' },
    [STAMP_POSITION.TOP_LEFT]: { vertical: 'end', horizontal: 'start' },
    [STAMP_POSITION.TOP_CENTER]: { vertical: 'end', horizontal: 'center' },
    [STAMP_POSITION.TOP_RIGHT]: { vertical: 'end', horizontal: 'end' },
}

/**
 * Candidate coordinates along one axis, most preferred first: from the start edge, from
 * the end edge, or outwards from the centre. Every candidate keeps the stamp inside.
 */
function candidates(min: number, max: number, alignment: Alignment): number[] {
    if (max < min) return []
    const values: number[] = []
    if (alignment === 'start') {
        for (let value = min; value <= max; value += PLACEMENT.STEP) values.push(value)
    } else if (alignment === 'end') {
        for (let value = max; value >= min; value -= PLACEMENT.STEP) values.push(value)
    } else {
        const centre = (min + max) / 2
        values.push(centre)
        for (let offset = PLACEMENT.STEP; centre - offset >= min || centre + offset <= max; offset += PLACEMENT.STEP) {
            if (centre - offset >= min) values.push(centre - offset)
            if (centre + offset <= max) values.push(centre + offset)
        }
    }
    return values
}

/**
 * First free position for the stamp, closest to the preferred position: rows are tried
 * from the preferred edge (foot or head of the page) and, within a row, from the
 * preferred side. The stamp never covers content: occupied areas keep a clearance.
 */
export function findFreeSlot(
    visibleBox: Rect,
    stamp: StampDimensions,
    occupied: readonly Rect[],
    position: StampPosition = STAMP_POSITION.BOTTOM_LEFT
): Rect | null {
    const area: Rect = expand(visibleBox, -PLACEMENT.MARGIN)
    const obstacles = occupied
        .map((rect) => expand(rect, PLACEMENT.CLEARANCE))
        .filter((rect) => intersects(rect, area))
    const { vertical, horizontal } = ALIGNMENT[position]
    const columns = candidates(area.x1, area.x2 - stamp.width, horizontal)

    for (const y of candidates(area.y1, area.y2 - stamp.height, vertical)) {
        for (const x of columns) {
            const candidate: Rect = { x1: x, y1: y, x2: x + stamp.width, y2: y + stamp.height }
            if (!obstacles.some((obstacle) => intersects(obstacle, candidate))) {
                return candidate
            }
        }
    }
    return null
}
