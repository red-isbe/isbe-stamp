import { describe, expect, it } from 'vitest'
import { toSha256Hex } from '../../../src/domain/hash.js'
import { parseIsbeDid } from '../../../src/infrastructure/identity/isbe-did.js'
import { RegistryIssuerLookup } from '../../../src/infrastructure/ledger/registry-issuer-lookup.js'
import { FAKE_ISSUER_DID, FakeRegistryReader } from '../../support/fakes.js'

const HASH = toSha256Hex(`0x${'ab'.repeat(32)}`)
const ACCOUNT = '0x1111111111111111111111111111111111111111'

describe('RegistryIssuerLookup', () => {
    it('GIVEN records of a hash for a DID and an account WHEN looking it up for each identity THEN returns only that identity record', async () => {
        const reader = new FakeRegistryReader()
        reader.add(HASH, { didBytes32: parseIsbeDid(FAKE_ISSUER_DID).bytes32, blockNumber: 5n, transactionHash: '0xdid' })
        reader.add(HASH, { account: ACCOUNT, blockNumber: 6n, transactionHash: '0xaccount' })
        const lookup = new RegistryIssuerLookup(async () => reader)

        expect(await lookup.findRegistrationOf(HASH, { issuerDid: FAKE_ISSUER_DID, issuerAccount: null })).toMatchObject({ blockNumber: 5n, transactionHash: '0xdid' })
        expect(await lookup.findRegistrationOf(HASH, { issuerDid: null, issuerAccount: ACCOUNT })).toMatchObject({ blockNumber: 6n, transactionHash: '0xaccount' })
        expect(await lookup.findRegistrationOf(HASH, { issuerDid: 'did:isbe:uc-dev:z1Entity', issuerAccount: null })).toBeNull()
        expect(await lookup.findRegistrationOf(HASH, { issuerDid: null, issuerAccount: null })).toBeNull()
    })
})
