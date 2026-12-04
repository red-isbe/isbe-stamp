import { describe, expect, it } from 'vitest'
import { TOKEN, tokenize, type Token } from '../../../src/infrastructure/pdf/content-tokenizer.js'

const tokens = (source: string | Uint8Array): Token[] => [
    ...tokenize(typeof source === 'string' ? Buffer.from(source, 'latin1') : source),
]
const operators = (source: string | Uint8Array): string[] =>
    tokens(source)
        .filter((token) => token.type === TOKEN.OPERATOR)
        .map((token) => token.text)

describe('tokenize', () => {
    it('GIVEN numbers, names and operators WHEN tokenizing THEN classifies them', () => {
        expect(tokens('1 0 0 1 -50.5 .5 cm /F1 12 Tf')).toEqual([
            { type: TOKEN.NUMBER, text: '', value: 1 },
            { type: TOKEN.NUMBER, text: '', value: 0 },
            { type: TOKEN.NUMBER, text: '', value: 0 },
            { type: TOKEN.NUMBER, text: '', value: 1 },
            { type: TOKEN.NUMBER, text: '', value: -50.5 },
            { type: TOKEN.NUMBER, text: '', value: 0.5 },
            { type: TOKEN.OPERATOR, text: 'cm', value: 0 },
            { type: TOKEN.NAME, text: 'F1', value: 0 },
            { type: TOKEN.NUMBER, text: '', value: 12 },
            { type: TOKEN.OPERATOR, text: 'Tf', value: 0 },
        ])
    })

    it('GIVEN literal strings with nesting and escapes WHEN tokenizing THEN measures decoded bytes', () => {
        const [plain, nested, escaped] = tokens('(abc) (a(b)c) (\\(x\\)\\101\\n)')

        expect(plain).toEqual({ type: TOKEN.STRING, text: '', value: 3 })
        expect(nested?.value).toBe(5)
        expect(escaped?.value).toBe(5)
    })

    it('GIVEN a hex string WHEN tokenizing THEN counts bytes and does not confuse it with a dictionary', () => {
        expect(tokens('<48 656C6C6F> << /A 1 >>').map((token) => token.type)).toEqual([
            TOKEN.STRING,
            TOKEN.DICT_START,
            TOKEN.NAME,
            TOKEN.NUMBER,
            TOKEN.DICT_END,
        ])
        expect(tokens('<48656C6C6F>')[0]?.value).toBe(5)
    })

    it('GIVEN comments WHEN tokenizing THEN ignores them', () => {
        expect(operators('q % comment with Tj and (string\nQ')).toEqual(['q', 'Q'])
    })

    it('GIVEN inline image data containing EI bytes WHEN tokenizing THEN skips the binary data', () => {
        const binary = Buffer.concat([
            Buffer.from('q BI /W 2 /H 2 /BPC 8 /CS /G ID '),
            Buffer.from([0x45, 0x49, 0x28, 0xff, 0x45, 0x49]),
            Buffer.from(' EI Q'),
        ])

        expect(operators(binary)).toEqual(['q', 'BI', 'ID', 'EI', 'Q'])
    })
})
