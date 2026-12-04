import { describe, expect, it } from 'vitest'
import { InvalidPublicBaseUrlError, normalizePublicBaseUrl } from '../../../src/infrastructure/settings/public-base-url.js'

describe('normalizePublicBaseUrl', () => {
    it.each([
        ['https://evidence.example', 'https://evidence.example'],
        ['https://evidence.example/', 'https://evidence.example'],
        ['  https://Evidence.Example/isbe/ ', 'https://evidence.example/isbe'],
        ['https://evidence.example:8443', 'https://evidence.example:8443'],
        ['http://localhost:8081', 'http://localhost:8081'],
        ['http://stamp.localhost', 'http://stamp.localhost'],
    ])('GIVEN %s WHEN normalising THEN returns %s', (input, expected) => {
        expect(normalizePublicBaseUrl(input)).toBe(expected)
    })

    it.each([
        ['plain http on the internet', 'http://evidence.example'],
        ['a query', 'https://evidence.example/?key=1'],
        ['a fragment', 'https://evidence.example/#x'],
        ['credentials', 'https://user:pass@evidence.example'],
        ['another scheme', 'ftp://evidence.example'],
        ['no URL', 'evidence.example'],
    ])('GIVEN %s WHEN normalising THEN refuses it', (_, input) => {
        expect(() => normalizePublicBaseUrl(input)).toThrow(InvalidPublicBaseUrlError)
    })
})
