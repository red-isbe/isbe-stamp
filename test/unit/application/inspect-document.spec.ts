import { beforeEach, describe, expect, it } from 'vitest'
import { InspectDocument, MARKER_BACKING, REGISTRATION_PLAN } from '../../../src/application/inspect-document.js'
import { SetupIncompleteError } from '../../../src/infrastructure/ledger/gated-ledger.js'
import { PDF_SIGNATURE_STATE } from '../../../src/domain/stamp-policy.js'
import { NodeSha256Hasher } from '../../../src/infrastructure/crypto/node-sha256-hasher.js'
import {
    FAKE_SIGNER,
    FakeLedger,
    FakePdfInspector,
    FakeRegistryReader,
    FakeStampMarkerReader,
    FixedClock,
    InMemoryEvidenceRepository,
} from '../../support/fakes.js'

const hasher = new NodeSha256Hasher()
const PDF = new TextEncoder().encode('%PDF-1.7\n...contract...\n%%EOF\n')
const HASH = hasher.sha256(PDF)
const ORIGINAL = hasher.sha256(new TextEncoder().encode('original'))
const ENTITY_A = `0x00${'a1'.repeat(19)}${'0'.repeat(24)}`
const ENTITY_B = `0x00${'b2'.repeat(19)}${'0'.repeat(24)}`
const TX = `0x${'cd'.repeat(32)}`
const INCLUSION = { transactionHash: TX, blockNumber: 50n, registeredAt: new Date('2026-01-01T00:00:00Z'), signer: FAKE_SIGNER }

describe('InspectDocument', () => {
    let ledger: FakeLedger
    let inspector: FakePdfInspector
    let markers: FakeStampMarkerReader
    let registry: FakeRegistryReader
    let readerAvailable: boolean
    let inspect: InspectDocument

    beforeEach(() => {
        ledger = new FakeLedger(new FixedClock(new Date('2026-10-05T10:00:00Z')))
        inspector = new FakePdfInspector(PDF_SIGNATURE_STATE.UNSIGNED)
        markers = new FakeStampMarkerReader()
        registry = new FakeRegistryReader()
        readerAvailable = true
        inspect = new InspectDocument({
            hasher,
            inspector,
            markers,
            repository: new InMemoryEvidenceRepository(),
            ledger,
            reader: async () => {
                if (!readerAvailable) throw new Error('Configura primero la conexión con ISBE')
                return registry
            },
        })
    })

    it('GIVEN a new unsigned PDF WHEN inspecting THEN plans original and stamped registrations and sends nothing', async () => {
        const result = await inspect.execute(PDF)

        expect(result).toMatchObject({ hash: HASH, plan: REGISTRATION_PLAN.REGISTER_AND_STAMP, own: null, entities: 0 })
        expect(ledger.submissions).toEqual([])
    })

    it('GIVEN the entity already registered the hash WHEN inspecting THEN shows the original record and plans no transaction for it (H10)', async () => {
        ledger.seed(HASH, INCLUSION)

        const result = await inspect.execute(PDF)

        expect(result.plan).toBe(REGISTRATION_PLAN.ALREADY_REGISTERED)
        expect(result.own).toMatchObject({ transactionHash: TX, blockNumber: 50n })
    })

    it('GIVEN only another entity registered the hash WHEN inspecting THEN it does not block this entity', async () => {
        registry.add(HASH, { didBytes32: ENTITY_B })

        const result = await inspect.execute(PDF)

        expect(result.plan).toBe(REGISTRATION_PLAN.REGISTER_AND_STAMP)
        expect(result.entities).toBe(1)
    })

    it('GIVEN a certified PDF WHEN inspecting THEN plans the original hash only', async () => {
        inspector.signatureState = PDF_SIGNATURE_STATE.DOCMDP_NO_CHANGES

        expect((await inspect.execute(PDF)).plan).toBe(REGISTRATION_PLAN.REGISTER_ONLY)
    })

    it('GIVEN a stamp backed by its registration WHEN inspecting THEN asks the operator and marks the stamp as backed', async () => {
        registry.add(ORIGINAL, { didBytes32: ENTITY_A, transactionHash: TX })
        markers.found = { markers: [{ page: 1, transactionHash: TX, verificationUrl: `https://v/${ORIGINAL}`, referencedHash: ORIGINAL }], earlierRevisions: [] }

        const result = await inspect.execute(PDF)

        expect(result.plan).toBe(REGISTRATION_PLAN.NEEDS_DECISION)
        expect(result.priorStamp.markers[0]?.backing).toBe(MARKER_BACKING.BACKED)
    })

    it('GIVEN a stamp naming another transaction WHEN inspecting THEN the hash is registered but the stamp is not backed by it', async () => {
        registry.add(ORIGINAL, { didBytes32: ENTITY_A })
        markers.found = { markers: [{ page: 1, transactionHash: TX, verificationUrl: null, referencedHash: ORIGINAL }], earlierRevisions: [] }

        expect((await inspect.execute(PDF)).priorStamp.markers[0]?.backing).toBe(MARKER_BACKING.HASH_REGISTERED)
    })

    it('GIVEN a forged stamp WHEN inspecting THEN reports that nothing backs it', async () => {
        markers.found = { markers: [{ page: 1, transactionHash: TX, verificationUrl: null, referencedHash: ORIGINAL }], earlierRevisions: [] }

        expect((await inspect.execute(PDF)).priorStamp.markers[0]?.backing).toBe(MARKER_BACKING.NOT_REGISTERED)
    })

    it('GIVEN a registered stamped copy as an earlier revision WHEN inspecting THEN flags the file as modified after stamping', async () => {
        const stampedCopy = hasher.sha256(new TextEncoder().encode('stamped copy'))
        registry.add(stampedCopy, { didBytes32: ENTITY_A, parentHash: ORIGINAL })
        markers.found = { markers: [{ page: 1, transactionHash: TX, verificationUrl: null, referencedHash: ORIGINAL }], earlierRevisions: [ORIGINAL, stampedCopy] }

        const result = await inspect.execute(PDF)

        expect(result.priorStamp.modifiedAfterStamp).toBe(true)
        expect(result.priorStamp.registeredRevisions).toEqual([{ hash: stampedCopy, entities: 1, stampedCopy: true }])
    })

    it('GIVEN no ISBE access and an incomplete setup WHEN inspecting THEN still answers, saying what could not be checked', async () => {
        readerAvailable = false
        ledger.findOwnRegistration = async () => Promise.reject(new SetupIncompleteError())
        markers.found = { markers: [{ page: 1, transactionHash: TX, verificationUrl: null, referencedHash: ORIGINAL }], earlierRevisions: [] }

        const result = await inspect.execute(PDF)

        expect(result.own).toBeUndefined()
        expect(result.entities).toBeNull()
        expect(result.priorStamp.markers[0]?.backing).toBe(MARKER_BACKING.UNCHECKED)
    })
})
