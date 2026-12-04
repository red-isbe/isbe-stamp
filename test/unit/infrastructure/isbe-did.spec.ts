import { describe, expect, it } from 'vitest'
import { encodeBase58, getBytes, hexlify, randomBytes } from 'ethers'
import {
    DID_NETWORK,
    InvalidDidError,
    isbeDidFromBytes32,
    parseIsbeDid,
    parseServiceDid,
    serviceDidBytes32,
    serviceDidText,
} from '../../../src/infrastructure/identity/isbe-did.js'

/**
 * Both forms derived independently, as the DID CLI and the registry tests do it:
 * the identifier is the 0x00 version byte plus the last 19 bytes of the proof signature.
 */
function derive(network: string) {
    const proof = hexlify(randomBytes(65))
    const id20 = `0x00${proof.slice(-38)}`
    return {
        text: `did:isbe:${network}:z${encodeBase58(getBytes(id20))}`,
        bytes32: `${id20}${'0'.repeat(24)}`,
    }
}

describe('parseIsbeDid', () => {
    it.each(Array.from({ length: 20 }, (_, index) => index))(
        'GIVEN a CLI-style DID (#%i) WHEN parsing THEN yields the bytes32 the registry uses',
        () => {
            const { text, bytes32 } = derive(DID_NETWORK.DEVELOPMENT)

            expect(parseIsbeDid(text)).toEqual({ text, network: DID_NETWORK.DEVELOPMENT, bytes32 })
        }
    )

    it('GIVEN DIDs of each deployment WHEN parsing THEN reports the network', () => {
        for (const network of Object.values(DID_NETWORK)) {
            expect(parseIsbeDid(derive(network).text).network).toBe(network)
        }
    })

    it.each([
        ['another method', 'did:web:example.com'],
        ['an unknown deployment', 'did:isbe:uc-test:z1abc'],
        ['missing multibase prefix', 'did:isbe:uc:1abc'],
        ['non base58 characters', 'did:isbe:uc:z0OIl'],
        ['a service DID', 'did:isbe:svc:uc:z1abc:1'],
    ])('GIVEN %s WHEN parsing THEN rejects it', (_, value) => {
        expect(() => parseIsbeDid(value)).toThrow(InvalidDidError)
    })

    it('GIVEN an identifier without the 0x00 version byte WHEN parsing THEN rejects it', () => {
        const wrongVersion = `did:isbe:uc:z${encodeBase58(getBytes(`0x01${'ab'.repeat(19)}`))}`

        expect(() => parseIsbeDid(wrongVersion)).toThrow(/version/)
    })
})

describe('isbeDidFromBytes32', () => {
    it.each(Array.from({ length: 20 }, (_, index) => index))(
        'GIVEN a registry bytes32 and its network (#%i) WHEN building the DID THEN yields the CLI-style DID',
        () => {
            const { text, bytes32 } = derive(DID_NETWORK.DEVELOPMENT)

            expect(isbeDidFromBytes32(bytes32, DID_NETWORK.DEVELOPMENT)).toEqual({ text, network: DID_NETWORK.DEVELOPMENT, bytes32 })
        }
    )

    it.each([
        ['a non-zero version byte', `0x01${'ab'.repeat(19)}${'0'.repeat(24)}`],
        ['non-zero padding', `0x00${'ab'.repeat(19)}${'0'.repeat(23)}1`],
        ['a short value', '0x00abcd'],
    ])('GIVEN %s WHEN building the DID THEN rejects it', (_, bytes32) => {
        expect(() => isbeDidFromBytes32(bytes32, DID_NETWORK.PRODUCTION)).toThrow(InvalidDidError)
    })
})

describe('parseServiceDid', () => {
    // Synthetic controller; bytes32 as the Service DID Registry's computeServiceDid gives it: keccak256(abi.encode(controllerDid, uint64 nonce)).
    const REGISTERED = {
        text: 'did:isbe:svc:uc-pre:z1WbDpAk4LStSjZk6UMkK1nbKmsE:1',
        controller: '0x00a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1000000000000000000000000',
        bytes32: '0x994570107238020aa3b987eceac4e16b7659a7b880dc909cf13a29dd7e556ad5',
    }

    it('GIVEN a registered Service DID WHEN parsing its text THEN yields the bytes32 the registry computes', () => {
        const parsed = parseServiceDid(REGISTERED.text)

        expect(parsed).toEqual({
            bytes32: REGISTERED.bytes32,
            text: REGISTERED.text,
            controller: parseIsbeDid('did:isbe:uc-pre:z1WbDpAk4LStSjZk6UMkK1nbKmsE'),
            nonce: 1n,
        })
        expect(parsed.controller?.bytes32).toBe(REGISTERED.controller)
    })

    it('GIVEN the bytes32 form WHEN parsing THEN keeps it, normalized, with controller and nonce unknown', () => {
        expect(parseServiceDid(REGISTERED.bytes32.toUpperCase().replace('0X', '0x'))).toEqual({
            bytes32: REGISTERED.bytes32,
            text: null,
            controller: null,
            nonce: null,
        })
    })

    it.each(Object.values(DID_NETWORK))('GIVEN an entity DID on %s WHEN building its Service DID text THEN parses back to the same bytes32', (network) => {
        const entity = parseIsbeDid(derive(network).text)
        const text = serviceDidText(entity, 7n)

        expect(text).toBe(entity.text.replace('did:isbe:', 'did:isbe:svc:') + ':7')
        expect(parseServiceDid(text).bytes32).toBe(serviceDidBytes32(entity.bytes32, 7n))
    })

    it.each([
        ['an entity DID', 'did:isbe:uc-pre:z1WbDpAk4LStSjZk6UMkK1nbKmsE'],
        ['no nonce', 'did:isbe:svc:uc-pre:z1WbDpAk4LStSjZk6UMkK1nbKmsE'],
        ['nonce zero', 'did:isbe:svc:uc-pre:z1WbDpAk4LStSjZk6UMkK1nbKmsE:0'],
        ['a nonce over uint64', `did:isbe:svc:uc-pre:z1WbDpAk4LStSjZk6UMkK1nbKmsE:${1n << 64n}`],
        ['an unknown network', 'did:isbe:svc:uc-test:z1WbDpAk4LStSjZk6UMkK1nbKmsE:1'],
        ['a short hex value', '0x99457010'],
    ])('GIVEN %s WHEN parsing THEN rejects it', (_, value) => {
        expect(() => parseServiceDid(value)).toThrow(InvalidDidError)
    })
})
