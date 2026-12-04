import { describe, expect, it } from 'vitest'
import { InvalidHashError } from '../../../src/domain/errors.js'
import { isSha256Hex, toSha256Hex } from '../../../src/domain/hash.js'
import { NodeSha256Hasher } from '../../../src/infrastructure/crypto/node-sha256-hasher.js'

// FIPS 180-2 test vector for "abc"
const ABC_SHA256 =
    '0xba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'

describe('Sha256Hex', () => {
    it('GIVEN uppercase hex WHEN normalizing THEN returns lowercase', () => {
        expect(toSha256Hex(ABC_SHA256.toUpperCase().replace('0X', '0x'))).toBe(
            ABC_SHA256
        )
    })

    it.each([
        ['missing prefix', ABC_SHA256.slice(2)],
        ['too short', ABC_SHA256.slice(0, -2)],
        ['non hex', `0x${'z'.repeat(64)}`],
        ['zero hash', `0x${'0'.repeat(64)}`],
    ])('GIVEN %s WHEN normalizing THEN throws', (_, value) => {
        expect(() => toSha256Hex(value)).toThrow(InvalidHashError)
        expect(isSha256Hex(value)).toBe(false)
    })
})

describe('NodeSha256Hasher', () => {
    it('GIVEN the FIPS vector WHEN hashing THEN matches the bytes32 expected by the contract', () => {
        const hash = new NodeSha256Hasher().sha256(new TextEncoder().encode('abc'))

        expect(hash).toBe(ABC_SHA256)
    })
})
