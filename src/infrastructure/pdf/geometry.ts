/** Axis-aligned rectangle in PDF user space (origin bottom-left). */
export interface Rect {
    x1: number
    y1: number
    x2: number
    y2: number
}

/** PDF transformation matrix [a b c d e f]. */
export type Matrix = readonly [number, number, number, number, number, number]

export const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0]

/** m1 × m2: applies m1 first, then m2 (PDF concatenation order). */
export function multiply(m1: Matrix, m2: Matrix): Matrix {
    const [a1, b1, c1, d1, e1, f1] = m1
    const [a2, b2, c2, d2, e2, f2] = m2
    return [
        a1 * a2 + b1 * c2,
        a1 * b2 + b1 * d2,
        c1 * a2 + d1 * c2,
        c1 * b2 + d1 * d2,
        e1 * a2 + f1 * c2 + e2,
        e1 * b2 + f1 * d2 + f2,
    ]
}

export function translation(tx: number, ty: number): Matrix {
    return [1, 0, 0, 1, tx, ty]
}

export interface Point {
    x: number
    y: number
}

export function transformPoint(m: Matrix, x: number, y: number): Point {
    return { x: m[0] * x + m[2] * y + m[4], y: m[1] * x + m[3] * y + m[5] }
}

/** Bounding box of a set of points. */
export function boundingBox(points: readonly Point[]): Rect | null {
    if (points.length === 0) return null
    let x1 = Infinity
    let y1 = Infinity
    let x2 = -Infinity
    let y2 = -Infinity
    for (const { x, y } of points) {
        x1 = Math.min(x1, x)
        y1 = Math.min(y1, y)
        x2 = Math.max(x2, x)
        y2 = Math.max(y2, y)
    }
    return { x1, y1, x2, y2 }
}

/** Bounding box of a rectangle after an arbitrary (rotating, skewing) transformation. */
export function transformRect(m: Matrix, rect: Rect): Rect {
    return boundingBox([
        transformPoint(m, rect.x1, rect.y1),
        transformPoint(m, rect.x2, rect.y1),
        transformPoint(m, rect.x1, rect.y2),
        transformPoint(m, rect.x2, rect.y2),
    ]) as Rect
}

export function expand(rect: Rect, by: number): Rect {
    return { x1: rect.x1 - by, y1: rect.y1 - by, x2: rect.x2 + by, y2: rect.y2 + by }
}

export function intersects(a: Rect, b: Rect): boolean {
    return a.x1 < b.x2 && b.x1 < a.x2 && a.y1 < b.y2 && b.y1 < a.y2
}

/** Normalizes a PDF rectangle array [llx lly urx ury] given in any corner order. */
export function rectFromArray(values: readonly number[]): Rect | null {
    const [a, b, c, d] = values
    if (a === undefined || b === undefined || c === undefined || d === undefined) {
        return null
    }
    return {
        x1: Math.min(a, c),
        y1: Math.min(b, d),
        x2: Math.max(a, c),
        y2: Math.max(b, d),
    }
}
