/**
 * Minimal PDF content stream tokenizer (ISO 32000-1 §7.2, §8.9.7 inline images).
 * It only needs operands and operators; it never interprets strings as text.
 */

export const TOKEN = {
    NUMBER: 'number',
    NAME: 'name',
    STRING: 'string',
    OPERATOR: 'operator',
    ARRAY_START: 'array-start',
    ARRAY_END: 'array-end',
    DICT_START: 'dict-start',
    DICT_END: 'dict-end',
} as const

export type TokenType = (typeof TOKEN)[keyof typeof TOKEN]

export interface Token {
    type: TokenType
    /** Operator or name text; empty for other tokens. */
    text: string
    /** Numeric value for NUMBER; decoded byte length for STRING. */
    value: number
}

const WHITESPACE = new Set([0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20])
const DELIMITERS = new Set([...'()<>[]{}/%'].map((c) => c.charCodeAt(0)))
const NUMBER_PATTERN = /^[+-]?(\d+\.?\d*|\.\d+)$/

function isRegular(byte: number): boolean {
    return !WHITESPACE.has(byte) && !DELIMITERS.has(byte)
}

export function* tokenize(bytes: Uint8Array): Generator<Token> {
    let pos = 0
    const length = bytes.length

    while (pos < length) {
        const byte = bytes[pos] as number

        if (WHITESPACE.has(byte)) {
            pos++
        } else if (byte === 0x25 /* % */) {
            while (pos < length && bytes[pos] !== 0x0a && bytes[pos] !== 0x0d) pos++
        } else if (byte === 0x28 /* ( */) {
            const { end, size } = readLiteralString(bytes, pos)
            pos = end
            yield { type: TOKEN.STRING, text: '', value: size }
        } else if (byte === 0x3c /* < */ && bytes[pos + 1] === 0x3c) {
            pos += 2
            yield { type: TOKEN.DICT_START, text: '', value: 0 }
        } else if (byte === 0x3e /* > */ && bytes[pos + 1] === 0x3e) {
            pos += 2
            yield { type: TOKEN.DICT_END, text: '', value: 0 }
        } else if (byte === 0x3c) {
            let digits = 0
            pos++
            while (pos < length && bytes[pos] !== 0x3e) {
                if (!WHITESPACE.has(bytes[pos] as number)) digits++
                pos++
            }
            pos++
            yield { type: TOKEN.STRING, text: '', value: Math.ceil(digits / 2) }
        } else if (byte === 0x5b /* [ */) {
            pos++
            yield { type: TOKEN.ARRAY_START, text: '', value: 0 }
        } else if (byte === 0x5d /* ] */) {
            pos++
            yield { type: TOKEN.ARRAY_END, text: '', value: 0 }
        } else if (byte === 0x2f /* / */) {
            const start = ++pos
            while (pos < length && isRegular(bytes[pos] as number)) pos++
            yield { type: TOKEN.NAME, text: latin1(bytes, start, pos), value: 0 }
        } else if (isRegular(byte)) {
            const start = pos
            while (pos < length && isRegular(bytes[pos] as number)) pos++
            const word = latin1(bytes, start, pos)
            if (NUMBER_PATTERN.test(word)) {
                yield { type: TOKEN.NUMBER, text: '', value: Number(word) }
            } else {
                yield { type: TOKEN.OPERATOR, text: word, value: 0 }
                // Inline image data is raw binary: skip it up to the EI operator.
                if (word === 'ID') pos = skipInlineImageData(bytes, pos)
            }
        } else {
            // Stray delimiter such as '{', '}' or a lone '>': ignore it.
            pos++
        }
    }
}

interface LiteralString {
    end: number
    size: number
}

function readLiteralString(bytes: Uint8Array, start: number): LiteralString {
    let pos = start + 1
    let depth = 1
    let size = 0
    while (pos < bytes.length && depth > 0) {
        const byte = bytes[pos] as number
        if (byte === 0x5c /* \ */) {
            const next = bytes[pos + 1]
            if (next !== undefined && next >= 0x30 && next <= 0x37) {
                // Octal escape: up to three digits encode one byte.
                pos += 2
                let digits = 1
                while (digits < 3 && (bytes[pos] ?? 0) >= 0x30 && (bytes[pos] ?? 0) <= 0x37) {
                    pos++
                    digits++
                }
                size++
                continue
            }
            if (next === 0x0d || next === 0x0a) {
                // Line continuation: produces no byte.
                pos += next === 0x0d && bytes[pos + 2] === 0x0a ? 3 : 2
                continue
            }
            pos += 2
            size++
            continue
        }
        if (byte === 0x28) depth++
        if (byte === 0x29) depth--
        if (depth > 0) size++
        pos++
    }
    return { end: pos, size }
}

/** Returns the position of the EI operator that ends the inline image data. */
function skipInlineImageData(bytes: Uint8Array, afterId: number): number {
    // A single whitespace separates ID from the data.
    let pos = afterId + 1
    while (pos + 1 < bytes.length) {
        if (
            bytes[pos] === 0x45 /* E */ &&
            bytes[pos + 1] === 0x49 /* I */ &&
            WHITESPACE.has(bytes[pos - 1] as number) &&
            (pos + 2 >= bytes.length || WHITESPACE.has(bytes[pos + 2] as number))
        ) {
            return pos
        }
        pos++
    }
    return bytes.length
}

function latin1(bytes: Uint8Array, start: number, end: number): string {
    return Buffer.from(bytes.subarray(start, end)).toString('latin1')
}
