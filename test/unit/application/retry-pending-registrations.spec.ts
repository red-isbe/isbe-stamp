import { beforeEach, describe, expect, it } from 'vitest'
import { INCLUSION_OUTCOME } from '../../../src/application/ports/evidence-ledger.js'
import { RegisterEvidence } from '../../../src/application/register-evidence.js'
import { RetryPendingRegistrations } from '../../../src/application/retry-pending-registrations.js'
import {
    REGISTRATION_KIND,
    REGISTRATION_STATUS,
    STAMP_SKIP_REASON,
    STAMP_STATUS,
    draftRegistration,
    markIncluded,
    markSubmitted,
    type EvidenceDocument,
} from '../../../src/domain/evidence.js'
import { PDF_SIGNATURE_STATE, STAMP_POLICY } from '../../../src/domain/stamp-policy.js'
import { NodeSha256Hasher } from '../../../src/infrastructure/crypto/node-sha256-hasher.js'
import {
    REPLACEMENT,
    FAKE_ISSUER_DID,
    FAKE_SIGNER,
    FakeIssuerRecords,
    FakeLedger,
    FakePdfInspector,
    FakePdfStamper,
    MutableClock,
    InMemoryDocumentStore,
    InMemoryEvidenceRepository,
    SequentialIds,
} from '../../support/fakes.js'

const NOW = new Date('2026-10-05T10:00:00Z')
const SUBMITTED_AT = NOW
const HOUR = 60 * 60_000
const PDF = new TextEncoder().encode('%PDF-1.7\n...original...\n%%EOF\n')
const SETTINGS = {
    verificationBaseUrl: () => 'https://verificacion.redisbe.com',
    inclusionTimeoutMs: 1_000,
    maxAttempts: 3,
    retryBaseDelayMs: 60_000,
    retryMaxDelayMs: 600_000,
}

describe('RetryPendingRegistrations', () => {
    const hasher = new NodeSha256Hasher()
    const originalHash = hasher.sha256(PDF)
    let clock: MutableClock
    let ledger: FakeLedger
    let issuerRecords: FakeIssuerRecords
    let repository: InMemoryEvidenceRepository
    let documents: InMemoryDocumentStore
    let stamper: FakePdfStamper
    let register: RegisterEvidence
    let retry: RetryPendingRegistrations

    beforeEach(() => {
        clock = new MutableClock(NOW)
        ledger = new FakeLedger(clock)
        issuerRecords = new FakeIssuerRecords()
        repository = new InMemoryEvidenceRepository()
        documents = new InMemoryDocumentStore()
        stamper = new FakePdfStamper()
        const deps = { ledger, repository, documents, stamper, hasher, clock, issuerRecords }
        register = new RegisterEvidence(
            {
                ...deps,
                inspector: new FakePdfInspector(PDF_SIGNATURE_STATE.UNSIGNED),
                clock,
                ids: new SequentialIds(),
            },
            SETTINGS
        )
        retry = new RetryPendingRegistrations(deps, SETTINGS)
    })

    /** Saves a document straight into the record, as a previous run would have left it. */
    async function seed(document: Partial<EvidenceDocument>): Promise<EvidenceDocument> {
        const full: EvidenceDocument = {
            id: 'seeded',
            fileName: 'seeded.pdf',
            issuerDid: FAKE_ISSUER_DID,
            issuerAccount: null,
            signatureState: PDF_SIGNATURE_STATE.UNSIGNED,
            stampPolicy: STAMP_POLICY.VISUAL_STAMP,
            stampStatus: STAMP_STATUS.PENDING,
            stampSkipReason: null,
            original: draftRegistration(REGISTRATION_KIND.ORIGINAL, originalHash),
            stamped: null,
            createdAt: NOW,
            ...document,
        }
        await repository.save(full)
        return full
    }

    it('GIVEN an original that timed out at upload WHEN it is confirmed later THEN registers it and finishes the stamp', async () => {
        ledger.outcomes.push(INCLUSION_OUTCOME.TIMED_OUT)
        await register.execute({ fileName: 'contract.pdf', pdf: PDF })
        clock.advance(SETTINGS.retryBaseDelayMs)

        const summary = await retry.execute()

        expect(summary).toEqual({ checked: 1, completed: 1, stillPending: 0, errored: 0 })
        const document = await repository.findByHash(originalHash)
        expect(document?.original.status).toBe(REGISTRATION_STATUS.REGISTERED)
        expect(document?.stampStatus).toBe(STAMP_STATUS.STAMPED)
        expect(document?.stamped?.status).toBe(REGISTRATION_STATUS.REGISTERED)
        expect(await documents.load(document!.stamped!.hash)).not.toBeNull()
        expect(ledger.submissions).toHaveLength(2)
    })

    it('GIVEN a pending original already mined while Stamp was down WHEN retrying THEN uses the on-chain record without resending', async () => {
        await seed({ original: markSubmitted(draftRegistration(REGISTRATION_KIND.ORIGINAL, originalHash), '0xold', SUBMITTED_AT) })
        await documents.save(originalHash, PDF)
        ledger.seed(originalHash, { transactionHash: '0xold', blockNumber: 7n, registeredAt: NOW, signer: FAKE_SIGNER })

        await retry.execute()

        const document = await repository.findByHash(originalHash)
        expect(document?.original.inclusion?.transactionHash).toBe('0xold')
        expect(ledger.submissions.map((s) => s.parentHash)).toEqual([originalHash])
    })

    it('GIVEN a draft left by a crash before sending WHEN retrying THEN submits it and finishes the flow', async () => {
        await seed({})
        await documents.save(originalHash, PDF)

        const summary = await retry.execute()

        expect(summary.completed).toBe(1)
        expect(ledger.submissions[0]).toEqual({ hash: originalHash, parentHash: null, nonce: 0, replaced: null })
        expect((await repository.findByHash(originalHash))?.stamped?.status).toBe(REGISTRATION_STATUS.REGISTERED)
    })

    it('GIVEN a transaction that never gets included WHEN retrying THEN resubmits up to maxAttempts and then marks it failed', async () => {
        ledger.outcomes.push(...Array<typeof INCLUSION_OUTCOME.TIMED_OUT>(10).fill(INCLUSION_OUTCOME.TIMED_OUT))
        await register.execute({ fileName: 'contract.pdf', pdf: PDF })

        const runs = []
        for (let run = 0; run < 3; run++) {
            clock.advance(HOUR)
            runs.push(await retry.execute())
        }

        expect(runs.map((run) => run.stillPending)).toEqual([1, 1, 0])
        const document = await repository.findByHash(originalHash)
        expect(document?.original.status).toBe(REGISTRATION_STATUS.FAILED)
        expect(document?.original.attempts).toBe(3)
        expect(document?.original.lastError).toBe('Not included after 3 attempts')
        expect(ledger.submissions).toHaveLength(3)
    })

    it('GIVEN a pending registration within its backoff WHEN retrying THEN checks the chain but does not resend', async () => {
        ledger.outcomes.push(INCLUSION_OUTCOME.TIMED_OUT)
        await register.execute({ fileName: 'contract.pdf', pdf: PDF })
        clock.advance(SETTINGS.retryBaseDelayMs - 1)

        const early = await retry.execute()

        expect(early).toMatchObject({ checked: 1, stillPending: 1 })
        expect(ledger.submissions).toHaveLength(1)

        clock.advance(1)
        await retry.execute()

        expect(ledger.submissions.length).toBeGreaterThan(1)
    })

    it('GIVEN a pending registration mined during its backoff WHEN retrying THEN marks it registered without waiting', async () => {
        ledger.outcomes.push(INCLUSION_OUTCOME.TIMED_OUT)
        await register.execute({ fileName: 'contract.pdf', pdf: PDF })
        ledger.seed(originalHash, { transactionHash: '0x1', blockNumber: 7n, registeredAt: NOW, signer: FAKE_SIGNER })

        await retry.execute()

        expect((await repository.findByHash(originalHash))?.original.status).toBe(REGISTRATION_STATUS.REGISTERED)
    })

    describe('explicit nonce per key', () => {
        async function stuckOriginal() {
            ledger.outcomes.push(INCLUSION_OUTCOME.TIMED_OUT, INCLUSION_OUTCOME.TIMED_OUT)
            await register.execute({ fileName: 'contract.pdf', pdf: PDF })
            clock.advance(SETTINGS.retryBaseDelayMs)
            return ledger.submissions[0]!
        }
        const originalSubmissions = () => ledger.submissions.filter((submission) => submission.hash === originalHash)

        it('GIVEN a stuck transaction WHEN resending THEN replaces it with the same nonce instead of adding another', async () => {
            const first = await stuckOriginal()

            await retry.execute()

            const document = await repository.findByHash(originalHash)
            expect(originalSubmissions()[1]).toMatchObject({ nonce: first.nonce, replaced: `0x${'1'.padStart(64, '0')}` })
            expect(document?.original.nonce).toBe(first.nonce)
            expect(document?.original.transactionHash).toBe(`0x${'2'.padStart(64, '0')}`)
        })

        it('GIVEN the node refuses the replacement as underpriced WHEN resending THEN keeps waiting for the previous transaction', async () => {
            await stuckOriginal()
            ledger.replacements.push(REPLACEMENT.UNDERPRICED)

            await retry.execute()

            // The previous transaction is still the one in flight, and it is the one that gets mined.
            const document = await repository.findByHash(originalHash)
            expect(originalSubmissions()).toHaveLength(1)
            expect(document?.original).toMatchObject({
                status: REGISTRATION_STATUS.REGISTERED,
                transactionHash: `0x${'1'.padStart(64, '0')}`,
                attempts: 2,
            })
        })

        it('GIVEN the nonce went to another transaction WHEN resending THEN sends with a fresh nonce', async () => {
            const first = await stuckOriginal()
            ledger.replacements.push(REPLACEMENT.NONCE_USED)

            await retry.execute()

            const [, resent] = originalSubmissions()
            expect(resent).toMatchObject({ replaced: null })
            expect(resent?.nonce).not.toBe(first.nonce)
        })

        it('GIVEN the nonce was used because our transaction was mined meanwhile WHEN resending THEN marks it registered without sending', async () => {
            await stuckOriginal()
            ledger.replacements.push(REPLACEMENT.NONCE_USED)
            ledger.minedWhenNonceUsed = { transactionHash: '0xmined', blockNumber: 9n, registeredAt: NOW, signer: FAKE_SIGNER }

            await retry.execute()

            const document = await repository.findByHash(originalHash)
            expect(originalSubmissions()).toHaveLength(1)
            expect(document?.original).toMatchObject({ status: REGISTRATION_STATUS.REGISTERED, transactionHash: '0xmined' })
        })
    })

    it('GIVEN a confirmed original whose stamp was never produced WHEN retrying THEN produces and registers the stamp', async () => {
        const original = markIncluded(
            markSubmitted(draftRegistration(REGISTRATION_KIND.ORIGINAL, originalHash), '0x1', SUBMITTED_AT),
            { transactionHash: '0x1', blockNumber: 5n, registeredAt: NOW, signer: FAKE_SIGNER }
        )
        await seed({ original })
        await documents.save(originalHash, PDF)

        await retry.execute()

        expect(stamper.calls).toHaveLength(1)
        expect((await repository.findByHash(originalHash))?.stamped?.parentHash).toBe(originalHash)
    })

    it('GIVEN an owed stamp whose original PDF is gone WHEN retrying THEN skips the stamp so it is not retried forever', async () => {
        const original = markIncluded(
            markSubmitted(draftRegistration(REGISTRATION_KIND.ORIGINAL, originalHash), '0x1', SUBMITTED_AT),
            { transactionHash: '0x1', blockNumber: 5n, registeredAt: NOW, signer: FAKE_SIGNER }
        )
        await seed({ original })

        const first = await retry.execute()
        const second = await retry.execute()

        expect(first.completed).toBe(1)
        expect(second.checked).toBe(0)
        const document = await repository.findByHash(originalHash)
        expect(document?.stampStatus).toBe(STAMP_STATUS.SKIPPED)
        expect(document?.stampSkipReason).toBe(STAMP_SKIP_REASON.ORIGINAL_DOCUMENT_MISSING)
    })

    describe('GIVEN a pending registration sent as the entity DID WHEN Stamp now acts as an account (mode changed)', () => {
        const ACCOUNT = '0x1111111111111111111111111111111111111111'
        const ENTITY = { issuerDid: FAKE_ISSUER_DID, issuerAccount: null }
        const sentAsEntity = () => markSubmitted(draftRegistration(REGISTRATION_KIND.ORIGINAL, originalHash), '0xold', SUBMITTED_AT, 4)

        beforeEach(async () => {
            await seed({ original: sentAsEntity() })
            await documents.save(originalHash, PDF)
            ledger.issuerDid = null
            ledger.issuerAccount = ACCOUNT
        })

        it('THEN confirms it once the chain has it for the entity, without sending anything as the account', async () => {
            issuerRecords.seed(originalHash, ENTITY, { transactionHash: '0xold', blockNumber: 9n, registeredAt: NOW, signer: FAKE_SIGNER })

            await retry.execute()

            const document = await repository.findByHash(originalHash)
            expect(document?.issuerDid).toBe(FAKE_ISSUER_DID)
            expect(document?.original).toMatchObject({ status: REGISTRATION_STATUS.REGISTERED, transactionHash: '0xold', lastError: null })
            expect(document?.original.inclusion?.blockNumber).toBe(9n)
            // The owed stamp cannot go out as the account either: it fails as never sent.
            expect(document?.stamped?.lastError).toBe(`Recorded for ${FAKE_ISSUER_DID}, but Stamp now acts for account ${ACCOUNT}: not sent`)
            expect(ledger.submissions).toHaveLength(0)
        })

        it('THEN keeps it pending, not resent, while its transaction may still be mined', async () => {
            await retry.execute()

            const document = await repository.findByHash(originalHash)
            expect(document?.original.status).toBe(REGISTRATION_STATUS.PENDING)
            expect(document?.original.lastError).toBe(
                `Recorded for ${FAKE_ISSUER_DID}, but Stamp now acts for account ${ACCOUNT}: sent as ${FAKE_ISSUER_DID}, waiting for that transaction (not resent)`
            )
            expect(ledger.submissions).toHaveLength(0)
        })

        it('THEN fails it as sent but not included once the longest backoff has passed', async () => {
            clock.advance(SETTINGS.retryMaxDelayMs)

            await retry.execute()

            const document = await repository.findByHash(originalHash)
            expect(document?.original.status).toBe(REGISTRATION_STATUS.FAILED)
            expect(document?.original.lastError).toBe(
                `Recorded for ${FAKE_ISSUER_DID}, but Stamp now acts for account ${ACCOUNT}: sent as ${FAKE_ISSUER_DID} but not included, and not resent`
            )
            expect(ledger.submissions).toHaveLength(0)
        })

        it('THEN keeps it pending with the reason when the registry cannot be read', async () => {
            clock.advance(SETTINGS.retryMaxDelayMs)
            issuerRecords.failure = new Error('RPC error')

            await retry.execute()

            const document = await repository.findByHash(originalHash)
            expect(document?.original).toMatchObject({ status: REGISTRATION_STATUS.PENDING, lastError: 'Ledger unavailable: RPC error' })
        })
    })

    it('GIVEN a pending registration sent for one DID WHEN Stamp now acts for another DID (key changed) THEN never resends it as the new DID', async () => {
        await seed({ original: markSubmitted(draftRegistration(REGISTRATION_KIND.ORIGINAL, originalHash), '0xold', SUBMITTED_AT) })
        ledger.issuerDid = 'did:isbe:uc-dev:z1Other'

        await retry.execute()

        const document = await repository.findByHash(originalHash)
        expect(document?.original.status).toBe(REGISTRATION_STATUS.PENDING)
        expect(ledger.submissions).toHaveLength(0)
    })

    it('GIVEN one draft whose ledger lookup fails WHEN retrying THEN it stays a draft with the reason and the others are processed', async () => {
        const otherPdf = new TextEncoder().encode('%PDF-1.7\n...other...\n%%EOF\n')
        const otherHash = hasher.sha256(otherPdf)
        await seed({ id: 'broken' })
        await seed({
            id: 'healthy',
            original: draftRegistration(REGISTRATION_KIND.ORIGINAL, otherHash),
            createdAt: new Date(NOW.getTime() + 1),
        })
        await documents.save(otherHash, otherPdf)
        ledger.failingLookups.add(originalHash)

        const summary = await retry.execute()

        expect(summary).toEqual({ checked: 2, completed: 1, stillPending: 1, errored: 0 })
        expect((await repository.findByHash(otherHash))?.original.status).toBe(REGISTRATION_STATUS.REGISTERED)
        const broken = await repository.findByHash(originalHash)
        expect(broken?.original.status).toBe(REGISTRATION_STATUS.DRAFT)
        expect(broken?.original.lastError).toBe('Ledger unavailable: RPC error')
    })
})
