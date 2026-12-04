import {
    PDFArray,
    PDFDict,
    PDFName,
    PDFNumber,
    PDFRawStream,
    PDFStream,
    decodePDFRawStream,
    type PDFPageLeaf,
} from '@cantoo/pdf-lib'
import { TOKEN, tokenize } from './content-tokenizer.js'
import {
    IDENTITY,
    boundingBox,
    expand,
    multiply,
    rectFromArray,
    transformPoint,
    transformRect,
    translation,
    type Matrix,
    type Point,
    type Rect,
} from './geometry.js'

/**
 * Conservative estimate of where a page paints something, used to place the stamp
 * without covering content. It over-approximates on purpose: glyph widths are
 * estimated generously, Bézier control points are included and anything it cannot
 * measure (shadings, unknown objects) counts as the whole page.
 */

// Wider than the average Latin glyph (~0.5 em) so estimates err on the large side.
const GLYPH_WIDTH_EM = 0.7
const DESCENT_EM = 0.3
const ASCENT_EM = 1.0

type Operand = number | string | Operand[] | StringOperand

interface StringOperand {
    bytes: number
}

interface GraphicsState {
    ctm: Matrix
    lineWidth: number
}

interface TextState {
    matrix: Matrix
    lineMatrix: Matrix
    fontSize: number
    leading: number
    horizontalScale: number
}

const FULL_PAGE: Rect = { x1: -Infinity, y1: -Infinity, x2: Infinity, y2: Infinity }

/** Returns the occupied rectangles of a page, or null when its content cannot be analysed. */
export function pageOccupancy(page: PDFPageLeaf): Rect[] | null {
    try {
        const occupied = [...annotationRects(page)]
        const resources = page.Resources()
        for (const stream of contentStreams(page)) {
            occupied.push(...interpret(stream, resources))
        }
        return occupied
    } catch {
        return null
    }
}

function contentStreams(page: PDFPageLeaf): Uint8Array[] {
    const contents = page.context.lookup(page.get(PDFName.of('Contents')))
    const streams: PDFRawStream[] = []
    if (contents instanceof PDFRawStream) streams.push(contents)
    if (contents instanceof PDFArray) {
        for (let index = 0; index < contents.size(); index++) {
            streams.push(contents.lookup(index, PDFRawStream))
        }
    }
    // Streams are concatenated: an operator may legally span two of them.
    const decoded = streams.map((stream) => decodePDFRawStream(stream).decode())
    const total = decoded.reduce((sum, part) => sum + part.length + 1, 0)
    const joined = new Uint8Array(total)
    let offset = 0
    for (const part of decoded) {
        joined.set(part, offset)
        joined[offset + part.length] = 0x0a
        offset += part.length + 1
    }
    return decoded.length === 0 ? [] : [joined]
}

/** Existing annotations (including visible signature widgets) must not be covered either. */
function annotationRects(page: PDFPageLeaf): Rect[] {
    const annots = page.Annots()
    const rects: Rect[] = []
    for (let index = 0; index < (annots?.size() ?? 0); index++) {
        const rect = annots
            ?.lookupMaybe(index, PDFDict)
            ?.lookupMaybe(PDFName.of('Rect'), PDFArray)
        const parsed = rect === undefined ? null : rectFromArray(numbers(rect))
        if (parsed !== null) rects.push(parsed)
    }
    return rects
}

function numbers(array: PDFArray): number[] {
    const values: number[] = []
    for (let index = 0; index < array.size(); index++) {
        const value = array.lookupMaybe(index, PDFNumber)
        if (value !== undefined) values.push(value.asNumber())
    }
    return values
}

function interpret(content: Uint8Array, resources: PDFDict | undefined): Rect[] {
    const occupied: Rect[] = []
    const stack: GraphicsState[] = []
    let gs: GraphicsState = { ctm: IDENTITY, lineWidth: 1 }
    let text: TextState = newTextState()
    let path: Point[] = []
    const operandStack: Operand[][] = [[]]

    const show = (bytes: number) => {
        const width = bytes * GLYPH_WIDTH_EM * text.fontSize * text.horizontalScale
        const box: Rect = {
            x1: 0,
            y1: -DESCENT_EM * text.fontSize,
            x2: width,
            y2: ASCENT_EM * text.fontSize,
        }
        occupied.push(transformRect(multiply(text.matrix, gs.ctm), box))
        text = { ...text, matrix: multiply(translation(width, 0), text.matrix) }
    }
    const moveText = (tx: number, ty: number) => {
        const lineMatrix = multiply(translation(tx, ty), text.lineMatrix)
        text = { ...text, lineMatrix, matrix: lineMatrix }
    }
    const nextLine = () => moveText(0, -text.leading)
    const addPoints = (...coords: number[]) => {
        for (let index = 0; index + 1 < coords.length; index += 2) {
            path.push(transformPoint(gs.ctm, coords[index] as number, coords[index + 1] as number))
        }
    }
    const paint = () => {
        const box = boundingBox(path)
        if (box !== null) occupied.push(expand(box, gs.lineWidth * scaleOf(gs.ctm)))
        path = []
    }
    const unitSquare = () => occupied.push(transformRect(gs.ctm, { x1: 0, y1: 0, x2: 1, y2: 1 }))

    for (const token of tokenize(content)) {
        const operands = operandStack.at(-1) as Operand[]
        switch (token.type) {
            case TOKEN.NUMBER:
                operands.push(token.value)
                continue
            case TOKEN.NAME:
                operands.push(token.text)
                continue
            case TOKEN.STRING:
                operands.push({ bytes: token.value })
                continue
            case TOKEN.ARRAY_START:
            case TOKEN.DICT_START:
                operandStack.push([])
                continue
            case TOKEN.ARRAY_END:
            case TOKEN.DICT_END: {
                const inner = operandStack.length > 1 ? (operandStack.pop() as Operand[]) : []
                ;(operandStack.at(-1) as Operand[]).push(inner)
                continue
            }
            case TOKEN.OPERATOR:
                break
        }

        const n = (index: number) => numberAt(operands, index)
        switch (token.text) {
            case 'q':
                stack.push(gs)
                break
            case 'Q':
                gs = stack.pop() ?? gs
                break
            case 'cm':
                gs = { ...gs, ctm: multiply(matrixFrom(operands), gs.ctm) }
                break
            case 'w':
                gs = { ...gs, lineWidth: n(0) }
                break
            case 'BT':
                text = { ...newTextState(), fontSize: text.fontSize, leading: text.leading, horizontalScale: text.horizontalScale }
                break
            case 'Tf':
                text = { ...text, fontSize: Math.abs(n(1)) }
                break
            case 'TL':
                text = { ...text, leading: n(0) }
                break
            case 'Tz':
                text = { ...text, horizontalScale: n(0) / 100 }
                break
            case 'Td':
                moveText(n(0), n(1))
                break
            case 'TD':
                text = { ...text, leading: -n(1) }
                moveText(n(0), n(1))
                break
            case 'Tm': {
                const matrix = matrixFrom(operands)
                text = { ...text, matrix, lineMatrix: matrix }
                break
            }
            case 'T*':
                nextLine()
                break
            case 'Tj':
                show(stringBytes(operands.at(-1)))
                break
            case "'":
            case '"':
                nextLine()
                show(stringBytes(operands.at(-1)))
                break
            case 'TJ':
                show(arrayStringBytes(operands.at(-1)))
                break
            case 'm':
            case 'l':
            case 'c':
            case 'v':
            case 'y':
                addPoints(...operands.filter((o): o is number => typeof o === 'number'))
                break
            case 're': {
                const [x, y, w, h] = [n(0), n(1), n(2), n(3)]
                addPoints(x, y, x + w, y, x, y + h, x + w, y + h)
                break
            }
            case 'S':
            case 's':
            case 'f':
            case 'F':
            case 'f*':
            case 'B':
            case 'B*':
            case 'b':
            case 'b*':
                paint()
                break
            case 'n':
                path = []
                break
            case 'Do':
                occupied.push(xObjectRect(resources, operands.at(-1), gs.ctm))
                break
            case 'EI':
                unitSquare()
                break
            case 'sh':
                occupied.push(FULL_PAGE)
                break
        }
        operandStack.splice(0, operandStack.length, [])
    }
    return occupied
}

function newTextState(): TextState {
    return { matrix: IDENTITY, lineMatrix: IDENTITY, fontSize: 12, leading: 0, horizontalScale: 1 }
}

function numberAt(operands: Operand[], index: number): number {
    const value = operands[index]
    return typeof value === 'number' ? value : 0
}

function matrixFrom(operands: Operand[]): Matrix {
    const values = operands.filter((o): o is number => typeof o === 'number')
    const [a = 1, b = 0, c = 0, d = 1, e = 0, f = 0] = values.slice(-6)
    return [a, b, c, d, e, f]
}

function isStringOperand(operand: Operand | undefined): operand is StringOperand {
    return typeof operand === 'object' && !Array.isArray(operand)
}

function stringBytes(operand: Operand | undefined): number {
    return isStringOperand(operand) ? operand.bytes : 0
}

function arrayStringBytes(operand: Operand | undefined): number {
    if (!Array.isArray(operand)) return 0
    return operand.reduce<number>((total, item) => total + stringBytes(item), 0)
}

/** Largest axis scale of a matrix, to convert line widths to user space. */
function scaleOf(m: Matrix): number {
    return Math.max(Math.hypot(m[0], m[1]), Math.hypot(m[2], m[3]))
}

function xObjectRect(resources: PDFDict | undefined, name: Operand | undefined, ctm: Matrix): Rect {
    const unit: Rect = { x1: 0, y1: 0, x2: 1, y2: 1 }
    if (typeof name !== 'string') return FULL_PAGE
    const xObject = resources
        ?.lookupMaybe(PDFName.of('XObject'), PDFDict)
        ?.lookupMaybe(PDFName.of(name), PDFStream)
    if (xObject === undefined) return FULL_PAGE

    const subtype = xObject.dict.lookupMaybe(PDFName.of('Subtype'), PDFName)
    if (subtype === PDFName.of('Image')) return transformRect(ctm, unit)

    const bbox = xObject.dict.lookupMaybe(PDFName.of('BBox'), PDFArray)
    const box = bbox === undefined ? null : rectFromArray(numbers(bbox))
    if (box === null) return FULL_PAGE
    const matrixArray = xObject.dict.lookupMaybe(PDFName.of('Matrix'), PDFArray)
    const matrix = matrixArray === undefined ? IDENTITY : matrixFrom(numbers(matrixArray))
    return transformRect(multiply(matrix, ctm), box)
}
