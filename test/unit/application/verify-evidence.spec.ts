import { beforeEach, describe, expect, it } from 'vitest'
import { RegisterEvidence } from '../../../src/application/register-evidence.js'
import { VerifyEvidence } from '../../../src/application/verify-evidence.js'
import { PDF_SIGNATURE_STATE } from '../../../src/domain/stamp-policy.js'
import { NodeSha256Hasher } from '../../../src/infrastructure/crypto/node-sha256-hasher.js'
import {
    FAKE_ISSUER_DID,
    FakeLedger,
    FakePdfInspector,
    FakePdfStamper,
    FakeRegistryReader,
    FixedClock,
    InMemoryDocumentStore,
    InMemoryEvidenceRepository,
    SequentialIds,
} from '../../support/fakes.js'

const hasher = new NodeSha256Hasher()
const PDF = new TextEncoder().encode('%PDF-1.7\n...contract...\n%%EOF\n')
const HASH = hasher.sha256(PDF)
const ENTITY_A = `0x00${'a1'.repeat(19)}${'0'.repeat(24)}`
const ENTITY_B = `0x00${'b2'.repeat(19)}${'0'.repeat(24)}`
const NOTARY = '0x1111111111111111111111111111111111111111'
const OTHER_NOTARY = '0x2222222222222222222222222222222222222222'
/** An ISBE DID whose 20 bytes are NOTARY's: the kinds must still never mix. */
const NOTARY_AS_DID = `${NOTARY}${'0'.repeat(24)}`

describe('VerifyEvidence', () => {
    let registry: FakeRegistryReader
    let repository: InMemoryEvidenceRepository
    let documents: InMemoryDocumentStore
    let verify: VerifyEvidence

    beforeEach(() => {
        registry = new FakeRegistryReader()
        repository = new InMemoryEvidenceRepository()
        documents = new InMemoryDocumentStore()
        verify = new VerifyEvidence({ reader: async () => registry, repository, documents, issuerDid: () => FAKE_ISSUER_DID })
    })

    it('GIVEN one entity registered the hash WHEN verifying THEN reports that single record', async () => {
        registry.add(HASH, { didBytes32: ENTITY_A, did: FAKE_ISSUER_DID })

        const report = await verify.execute(HASH)

        expect(report.total).toBe(1)
        expect(report.records).toHaveLength(1)
        expect(report.records[0]).toMatchObject({ did: FAKE_ISSUER_DID, own: true, parent: null })
    })

    it('GIVEN two entities registered the same hash WHEN verifying THEN reports both records separately, not only the first', async () => {
        registry.add(HASH, { didBytes32: ENTITY_A, did: FAKE_ISSUER_DID })
        registry.add(HASH, { didBytes32: ENTITY_B, did: 'did:isbe:uc-dev:z1Other', blockNumber: 205n })

        const report = await verify.execute(HASH)

        expect(report.total).toBe(2)
        expect(report.records.map((record) => [record.did, record.own, record.blockNumber])).toEqual([
            [FAKE_ISSUER_DID, true, 100n],
            ['did:isbe:uc-dev:z1Other', false, 205n],
        ])
    })

    it('GIVEN two Service DIDs of the same entity registered the hash WHEN verifying THEN there is one record for that entity', async () => {
        // Uniqueness is (hash, entity DID): the second Service DID of entity A adds nothing.
        registry.add(HASH, { didBytes32: ENTITY_A, serviceDid: `0x${'01'.repeat(32)}` })
        registry.add(HASH, { didBytes32: ENTITY_A, serviceDid: `0x${'02'.repeat(32)}` })

        const report = await verify.execute(HASH)

        expect(report.total).toBe(1)
        expect(report.records[0]?.serviceDid).toBe(`0x${'01'.repeat(32)}`)
    })

    it('GIVEN more records than a page WHEN verifying page by page THEN follows the contract paging', async () => {
        for (const index of [1, 2, 3, 4, 5]) registry.add(HASH, { didBytes32: `0x00${String(index).repeat(38)}${'0'.repeat(24)}` })

        const first = await verify.execute(HASH, 0, 2)
        const last = await verify.execute(HASH, 2, 2)
        const beyond = await verify.execute(HASH, 3, 2)

        expect([first.total, first.records.length, last.records.length, beyond.records.length]).toEqual([5, 2, 1, 0])
        expect(registry.pageCalls.map((call) => call.pageIndex)).toEqual([0, 2, 3])
    })

    it('GIVEN a stamped hash WHEN verifying THEN shows its original under the same entity', async () => {
        const original = hasher.sha256(new TextEncoder().encode('original'))
        registry.add(original, { didBytes32: ENTITY_A, blockNumber: 90n })
        registry.add(HASH, { didBytes32: ENTITY_A, parentHash: original })

        const report = await verify.execute(HASH)

        expect(report.records[0]?.parent?.hash).toBe(original)
        expect(report.records[0]?.parent?.record?.blockNumber).toBe(90n)
    })

    it('GIVEN a parent registered by another entity only WHEN verifying THEN does not attribute it to this record', async () => {
        const original = hasher.sha256(new TextEncoder().encode('original'))
        registry.add(original, { didBytes32: ENTITY_B })
        registry.add(HASH, { didBytes32: ENTITY_A, parentHash: original })

        const report = await verify.execute(HASH)

        expect(report.records[0]?.parent).toEqual({ hash: original, record: null })
    })

    it('GIVEN an unknown hash WHEN verifying THEN reports zero records instead of failing', async () => {
        const report = await verify.execute(HASH)

        expect(report).toMatchObject({ total: 0, records: [], local: null })
    })

    it('GIVEN no ISBE access WHEN verifying THEN the reason reaches the caller', async () => {
        verify = new VerifyEvidence({ reader: async () => Promise.reject(new Error('Configura primero la conexión con ISBE')), repository, documents, issuerDid: () => null })

        await expect(verify.execute(HASH)).rejects.toThrow('Configura primero la conexión con ISBE')
    })

    it('GIVEN a document registered by this instance WHEN verifying its original THEN describes the local copy and its stamped copy', async () => {
        const clock = new FixedClock(new Date('2026-10-05T10:00:00Z'))
        const register = new RegisterEvidence(
            { ledger: new FakeLedger(clock), repository, documents, inspector: new FakePdfInspector(PDF_SIGNATURE_STATE.UNSIGNED), stamper: new FakePdfStamper(), hasher, clock, ids: new SequentialIds() },
            { verificationBaseUrl: () => 'https://verificacion.redisbe.com', inclusionTimeoutMs: 1_000, maxAttempts: 3, retryBaseDelayMs: 60_000, retryMaxDelayMs: 600_000 }
        )
        const { document } = await register.execute({ fileName: 'contrato.pdf', pdf: PDF })

        const report = await verify.execute(HASH)

        expect(report.local).toEqual({
            documentId: document.id,
            fileName: 'contrato.pdf',
            kind: 'original',
            status: 'registered',
            availableLocally: true,
            published: false,
            related: { kind: 'stamped', hash: document.stamped?.hash, status: 'registered' },
        })
    })

    describe('records attributed to accounts (HASH_TIMESTAMP_ROLE, no DID)', () => {
        it('GIVEN an entity and an account registered the hash WHEN verifying THEN reports each with its own kind and never an account as a DID', async () => {
            registry.add(HASH, { account: NOTARY, signer: NOTARY, blockNumber: 210n })
            registry.add(HASH, { didBytes32: ENTITY_A, did: FAKE_ISSUER_DID })

            const report = await verify.execute(HASH)

            expect(report.total).toBe(2)
            expect(report.records.map((record) => [record.ownerKind, record.did, record.didBytes32, record.account])).toEqual([
                ['did', FAKE_ISSUER_DID, ENTITY_A, null],
                ['account', null, null, NOTARY],
            ])
            expect(report.records[1]).toMatchObject({ own: false, serviceDid: null, signer: NOTARY })
        })

        it('GIVEN Stamp in role mode WHEN verifying THEN marks only its account record as its own', async () => {
            verify = new VerifyEvidence({ reader: async () => registry, repository, documents, issuerDid: () => null, issuerAccount: () => NOTARY })
            registry.add(HASH, { didBytes32: NOTARY_AS_DID, did: 'did:isbe:uc-dev:z1Same20Bytes' })
            registry.add(HASH, { account: NOTARY })
            registry.add(HASH, { account: OTHER_NOTARY })

            const report = await verify.execute(HASH)

            expect(report.records.map((record) => [record.ownerKind, record.own])).toEqual([
                ['did', false],
                ['account', true],
                ['account', false],
            ])
        })

        it('GIVEN a stamped hash of an account WHEN verifying THEN finds its original under the same account only', async () => {
            const original = hasher.sha256(new TextEncoder().encode('original'))
            registry.add(original, { account: NOTARY, blockNumber: 90n })
            registry.add(HASH, { account: NOTARY, parentHash: original })
            registry.add(HASH, { account: OTHER_NOTARY, parentHash: original })
            registry.add(HASH, { didBytes32: NOTARY_AS_DID, parentHash: original })

            const report = await verify.execute(HASH)

            const parents = Object.fromEntries(report.records.map((record) => [`${record.ownerKind}:${record.account ?? record.didBytes32}`, record.parent?.record?.blockNumber ?? null]))
            expect(parents).toEqual({
                [`did:${NOTARY_AS_DID}`]: null,
                [`account:${NOTARY}`]: 90n,
                [`account:${OTHER_NOTARY}`]: null,
            })
        })
    })
})
