import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const PUBLIC = join(import.meta.dirname, '..', '..', '..', 'public')
// Each catalogue is a JSON object after `export default`, so it is read without a browser.
const catalogue = (file: string) => JSON.parse(readFileSync(join(PUBLIC, file), 'utf8').replace(/^[\s\S]*?export default /, '')) as Record<string, string>
const EN = catalogue('i18n-en.js')
const EN_SERVER = catalogue('i18n-en-server.js')
const SCRIPTS = readdirSync(PUBLIC).filter((file) => file.endsWith('.js') && !file.startsWith('i18n'))

/** Literal keys passed to t('…') in the UI scripts. */
function usedKeys(): Array<{ file: string; key: string }> {
    return SCRIPTS.flatMap((file) =>
        [...readFileSync(join(PUBLIC, file), 'utf8').matchAll(/\bt\(\s*'((?:[^'\\]|\\.)*)'/g)].map((match) => ({ file, key: match[1]!.replace(/\\(.)/g, '$1') }))
    )
}

const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort()

describe('English catalogue of the operator UI', () => {
    it('GIVEN every t() text in the UI scripts WHEN looking it up THEN it has an English entry', () => {
        const missing = usedKeys().filter(({ key }) => !(key in EN))

        expect(missing).toEqual([])
    })

    it('GIVEN every entry WHEN comparing both languages THEN they use the same placeholders', () => {
        const mismatched = [...Object.entries(EN), ...Object.entries(EN_SERVER)].filter(([source, target]) => placeholders(source).join() !== placeholders(target).join())

        expect(mismatched).toEqual([])
    })
})
