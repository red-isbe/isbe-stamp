import { describe, expect, it } from 'vitest'
import { DEFAULT_VERIFIER_URL, isbeNetwork, verificationBaseUrl } from '../../../src/infrastructure/config/isbe-networks.js'

describe('ISBE networks', () => {
    it('GIVEN the chain ids of PRE and PRO WHEN looking them up THEN returns their registry, portal and DID network', () => {
        expect(isbeNetwork(11073)).toMatchObject({ name: 'ISBE PRE', evidenceRegistry: '0xD44c2BcE325c2165b675E2969c8a1046444b63E4', verifierUrl: 'https://verifier.pre.portal.redisbe.com', didNetwork: 'uc-pre' })
        expect(isbeNetwork(33073)).toMatchObject({ name: 'ISBE PRO', evidenceRegistry: '0xCf6eb311780F49BcD8A49c9d9AF17A1f79d9842B', verifierUrl: 'https://verifier.portal.redisbe.com', didNetwork: 'uc' })
        expect(isbeNetwork(1337)).toBeNull()
        expect(isbeNetwork(null)).toBeNull()
    })

    it('GIVEN VERIFICATION_BASE_URL WHEN resolving the portal THEN it wins over the network', () => {
        expect(verificationBaseUrl('https://verifier.example', 11073)).toBe('https://verifier.example')
    })

    it('GIVEN no VERIFICATION_BASE_URL WHEN resolving the portal THEN takes the network\'s, or production\'s for any other', () => {
        expect(verificationBaseUrl(undefined, 11073)).toBe('https://verifier.pre.portal.redisbe.com')
        expect(verificationBaseUrl(undefined, 33073)).toBe('https://verifier.portal.redisbe.com')
        expect(verificationBaseUrl(undefined, 1337)).toBe(DEFAULT_VERIFIER_URL)
        expect(verificationBaseUrl(undefined, null)).toBe(DEFAULT_VERIFIER_URL)
    })
})
