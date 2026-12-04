import { beforeEach, describe, expect, it } from 'vitest'
import { INCLUSION_OUTCOME } from '../../../src/application/ports/evidence-ledger.js'
import { RegisterEvidence } from '../../../src/application/register-evidence.js'
import {
    RETRY_FAILED_OUTCOME,
    RetryFailedRegistration,
} from '../../../src/application/retry-failed-registration.js'
import { REGISTRATION_STATUS, STAMP_STATUS } from '../../../src/domain/evidence.js'
import { toSha256Hex } from '../../../src/domain/hash.js'
import { PDF_SIGNATURE_STATE } from '../../../src/domain/stamp-policy.js'
import { NodeSha256Hasher } from '../../../src/infrastructure/crypto/node-sha256-hasher.js'
import {
    FAKE_ISSUER_DID,
    FAKE_SIGNER,
    FakeIssuerRecords,
    FakeLedger,
    FakePdfInspector,
    FakePdfStamper,
    FixedClock,
    InMemoryDocumentStore,
    InMemoryEvidenceRepository,
    SequentialIds,
} from '../../support/fakes.js'

const PDF = new TextEncoder().encode('%PDF-1.7\n...original...\n%%EOF\n')
const SETTINGS = { verificationBaseUrl: () => 'https://verificacion.redisbe.com', inclusionTimeoutMs: 1_000, maxAttempts: 3, retryBaseDelayMs: 60_000, retryMaxDelayMs: 600_000 }

describe('RetryFailedRegistration', () => {
    const hasher = new NodeSha256Hasher()
    const originalHash = hasher.sha256(PDF)
    let ledger: FakeLedger
    let issuerRecords: FakeIssuerRecords
    let repository: InMemoryEvidenceRepository
    let register: RegisterEvidence
    let retryFailed: RetryFailedRegistration

    beforeEach(() => {
        const clock = new FixedClock(new Date('2026-10-05T10:00:00Z'))
        ledger = new FakeLedger(clock)
        issuerRecords = new FakeIssuerRecords()
        repository = new InMemoryEvidenceRepository()
        const deps = { ledger, repository, documents: new InMemoryDocumentStore(), stamper: new FakePdfStamper(), hasher, clock, issuerRecords }
        register = new RegisterEvidence(
            { ...deps, inspector: new FakePdfInspector(PDF_SIGNATURE_STATE.UNSIGNED), clock, ids: new SequentialIds() },
            SETTINGS
        )
        retryFailed = new RetryFailedRegistration(deps, SETTINGS)
    })

    it('GIVEN an original that failed to send WHEN the operator retries it THEN registers it and finishes the stamp', async () => {
        ledger.submitError = new Error('RPC unreachable')
        await register.execute({ fileName: 'contract.pdf', pdf: PDF })
        ledger.submitError = null

        const { outcome, document } = await retryFailed.execute(originalHash)

        expect(outcome).toBe(RETRY_FAILED_OUTCOME.RETRIED)
        expect(document?.original).toMatchObject({ status: REGISTRATION_STATUS.REGISTERED, attempts: 1, lastError: null })
        expect(document?.stampStatus).toBe(STAMP_STATUS.STAMPED)
        expect(document?.stamped?.status).toBe(REGISTRATION_STATUS.REGISTERED)
    })

    it('GIVEN a reverted original that is still rejected WHEN retried THEN fails again with the new reason', async () => {
        ledger.outcomes.push(INCLUSION_OUTCOME.REVERTED, INCLUSION_OUTCOME.REVERTED)
        await register.execute({ fileName: 'contract.pdf', pdf: PDF })

        const { document } = await retryFailed.execute(originalHash)

        expect(document?.original).toMatchObject({ status: REGISTRATION_STATUS.FAILED, lastError: 'RelationshipNotActive' })
        expect(ledger.submissions).toHaveLength(2)
    })

    it('GIVEN a stamped registration marked failed but actually on-chain WHEN retried by its hash THEN takes the on-chain record without resending', async () => {
        await register.execute({ fileName: 'contract.pdf', pdf: PDF })
        const stored = (await repository.findByHash(originalHash))!
        const stampedHash = stored.stamped!.hash
        await repository.save({
            ...stored,
            stamped: { ...stored.stamped!, status: REGISTRATION_STATUS.FAILED, lastError: 'reverted' },
        })
        ledger.submissions.length = 0

        const { outcome, document } = await retryFailed.execute(stampedHash)

        expect(outcome).toBe(RETRY_FAILED_OUTCOME.RETRIED)
        expect(document?.stamped?.status).toBe(REGISTRATION_STATUS.REGISTERED)
        expect(ledger.submissions).toEqual([])
    })

    it('GIVEN a PDF uploaded while the ledger was unconfigured WHEN retried on a configured ledger THEN adopts its DID and registers it', async () => {
        ledger.issuerDid = null
        ledger.submitError = new Error('Evidence ledger not configured')
        await register.execute({ fileName: 'contract.pdf', pdf: PDF })
        ledger.issuerDid = 'did:isbe:uc-dev:z1Entity'
        ledger.submitError = null

        const { document } = await retryFailed.execute(originalHash)

        expect(document?.issuerDid).toBe('did:isbe:uc-dev:z1Entity')
        expect(document?.original.status).toBe(REGISTRATION_STATUS.REGISTERED)
        expect(document?.stampStatus).toBe(STAMP_STATUS.STAMPED)
    })

    it('GIVEN a registration failed after a mode change but mined for the entity WHEN retried THEN confirms it for the entity without resending', async () => {
        ledger.outcomes.push(INCLUSION_OUTCOME.TIMED_OUT)
        await register.execute({ fileName: 'contract.pdf', pdf: PDF })
        const stored = (await repository.findByHash(originalHash))!
        await repository.save({ ...stored, original: { ...stored.original, status: REGISTRATION_STATUS.FAILED, lastError: 'not sent' } })
        ledger.issuerDid = null
        ledger.issuerAccount = '0x1111111111111111111111111111111111111111'
        issuerRecords.seed(originalHash, { issuerDid: FAKE_ISSUER_DID, issuerAccount: null }, {
            transactionHash: stored.original.transactionHash, blockNumber: 12n, registeredAt: new Date(), signer: FAKE_SIGNER,
        })

        const { document } = await retryFailed.execute(originalHash)

        expect(document?.issuerDid).toBe(FAKE_ISSUER_DID)
        expect(document?.original).toMatchObject({ status: REGISTRATION_STATUS.REGISTERED, transactionHash: stored.original.transactionHash })
        expect(ledger.submissions).toHaveLength(1)
    })

    it('GIVEN a registration once sent under another DID WHEN retried after the DID changed THEN still refuses to re-attribute it', async () => {
        ledger.outcomes.push(INCLUSION_OUTCOME.REVERTED)
        await register.execute({ fileName: 'contract.pdf', pdf: PDF })
        ledger.issuerDid = 'did:isbe:uc-dev:z1Other'

        const { document } = await retryFailed.execute(originalHash)

        expect(document?.original.status).toBe(REGISTRATION_STATUS.FAILED)
        expect(document?.original.lastError).toMatch(/but Stamp now acts for did:isbe:uc-dev:z1Other: not sent/)
        expect(ledger.submissions).toHaveLength(1)
    })

    it('GIVEN a registration that did not fail WHEN retried THEN refuses', async () => {
        await register.execute({ fileName: 'contract.pdf', pdf: PDF })

        const { outcome } = await retryFailed.execute(originalHash)

        expect(outcome).toBe(RETRY_FAILED_OUTCOME.NOT_FAILED)
    })

    it('GIVEN an unknown hash WHEN retried THEN reports not found', async () => {
        const { outcome } = await retryFailed.execute(toSha256Hex(`0x${'e'.repeat(64)}`))

        expect(outcome).toBe(RETRY_FAILED_OUTCOME.NOT_FOUND)
    })
})
