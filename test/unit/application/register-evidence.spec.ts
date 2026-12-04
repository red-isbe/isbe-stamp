import { beforeEach, describe, expect, it } from 'vitest'
import { INCLUSION_OUTCOME } from '../../../src/application/ports/evidence-ledger.js'
import { STAMP_OUTCOME } from '../../../src/application/ports/pdf.js'
import {
    REGISTER_EVIDENCE_WARNING,
    RegisterEvidence,
} from '../../../src/application/register-evidence.js'
import {
    REGISTRATION_STATUS,
    STAMP_SKIP_REASON,
    STAMP_STATUS,
} from '../../../src/domain/evidence.js'
import {
    PDF_SIGNATURE_STATE,
    STAMP_POLICY,
} from '../../../src/domain/stamp-policy.js'
import { NodeSha256Hasher } from '../../../src/infrastructure/crypto/node-sha256-hasher.js'
import {
    FAKE_ISSUER_DID,
    FAKE_SIGNER,
    FakeLedger,
    FakePdfInspector,
    FakePdfStamper,
    FixedClock,
    InMemoryEvidenceRepository,
    InMemoryDocumentStore,
    SequentialIds,
} from '../../support/fakes.js'

const NOW = new Date('2026-10-05T10:00:00Z')
const PDF = new TextEncoder().encode('%PDF-1.7\n...original content...\n%%EOF\n')
const VERIFICATION_BASE_URL = 'https://verificacion.redisbe.com/'

describe('RegisterEvidence', () => {
    const hasher = new NodeSha256Hasher()
    const originalHash = hasher.sha256(PDF)
    let ledger: FakeLedger
    let repository: InMemoryEvidenceRepository
    let inspector: FakePdfInspector
    let stamper: FakePdfStamper
    let documents: InMemoryDocumentStore
    let useCase: RegisterEvidence

    beforeEach(() => {
        const clock = new FixedClock(NOW)
        ledger = new FakeLedger(clock)
        repository = new InMemoryEvidenceRepository()
        inspector = new FakePdfInspector(PDF_SIGNATURE_STATE.UNSIGNED)
        stamper = new FakePdfStamper()
        documents = new InMemoryDocumentStore()
        useCase = new RegisterEvidence(
            {
                ledger,
                repository,
                inspector,
                stamper,
                hasher,
                clock,
                ids: new SequentialIds(),
                documents,
            },
            {
                verificationBaseUrl: () => VERIFICATION_BASE_URL,
                inclusionTimeoutMs: 1_000,
                maxAttempts: 3,
                retryBaseDelayMs: 60_000,
                retryMaxDelayMs: 600_000,
            }
        )
    })

    it('GIVEN an unsigned PDF WHEN registering THEN registers original and stamped chained by parentHash', async () => {
        const { document, stampedPdf, warnings } = await useCase.execute({
            fileName: 'contract.pdf',
            pdf: PDF,
        })

        expect(warnings).toEqual([])
        expect(stampedPdf).not.toBeNull()
        const stampedHash = hasher.sha256(stampedPdf!)
        expect(ledger.submissions).toEqual([
            { hash: originalHash, parentHash: null, nonce: 0, replaced: null },
            { hash: stampedHash, parentHash: originalHash, nonce: 1, replaced: null },
        ])
        expect(document.original.status).toBe(REGISTRATION_STATUS.REGISTERED)
        expect(document.stamped?.status).toBe(REGISTRATION_STATUS.REGISTERED)
        expect(document.stamped?.hash).toBe(stampedHash)
        expect(await repository.findByHash(stampedHash)).toEqual(document)
    })

    it('GIVEN a registered PDF WHEN recording it THEN attributes it to the ledger DID and keeps the on-chain signer', async () => {
        const { document } = await useCase.execute({ fileName: 'contract.pdf', pdf: PDF })

        expect(document.issuerDid).toBe(FAKE_ISSUER_DID)
        expect(document.original.inclusion?.signer).toBe(FAKE_SIGNER)
        expect(document.stamped?.inclusion?.signer).toBe(FAKE_SIGNER)
    })

    it('GIVEN Stamp in role mode WHEN recording a PDF THEN attributes it to the account and to no DID', async () => {
        ledger.issuerDid = null
        ledger.issuerAccount = '0x1111111111111111111111111111111111111111'

        const { document } = await useCase.execute({ fileName: 'contract.pdf', pdf: PDF })

        expect(document.issuerDid).toBeNull()
        expect(document.issuerAccount).toBe('0x1111111111111111111111111111111111111111')
        expect(document.original.status).toBe('registered')
        expect(await repository.findByHash(document.original.hash)).toMatchObject({ issuerDid: null, issuerAccount: '0x1111111111111111111111111111111111111111' })
    })

    it('GIVEN the stamped registration times out WHEN registering THEN keeps the stamped PDF stored but does not hand it out', async () => {
        ledger.outcomes.push(INCLUSION_OUTCOME.INCLUDED, INCLUSION_OUTCOME.TIMED_OUT)

        const { document, stampedPdf, warnings } = await useCase.execute({ fileName: 'contract.pdf', pdf: PDF })

        expect(document.stampStatus).toBe(STAMP_STATUS.STAMPED)
        expect(document.stamped?.status).toBe(REGISTRATION_STATUS.PENDING)
        expect(stampedPdf).toBeNull()
        expect(warnings).toEqual([REGISTER_EVIDENCE_WARNING.STAMPED_NOT_REGISTERED])
        expect(await documents.load(document.stamped!.hash)).not.toBeNull()
    })

    it('GIVEN the stamped registration reverts WHEN registering THEN does not hand out the stamped PDF and says it failed', async () => {
        ledger.outcomes.push(INCLUSION_OUTCOME.INCLUDED, INCLUSION_OUTCOME.REVERTED)

        const { document, stampedPdf, warnings } = await useCase.execute({ fileName: 'contract.pdf', pdf: PDF })

        expect(document.stamped?.status).toBe(REGISTRATION_STATUS.FAILED)
        expect(stampedPdf).toBeNull()
        expect(warnings).toEqual([REGISTER_EVIDENCE_WARNING.STAMPED_FAILED])
    })

    it('GIVEN an unsigned PDF WHEN stamping THEN preserves original bytes and encodes the original hash in the QR URL', async () => {
        const { document, stampedPdf } = await useCase.execute({
            fileName: 'contract.pdf',
            pdf: PDF,
        })

        expect(stampedPdf!.subarray(0, PDF.length)).toEqual(PDF)
        expect(stamper.calls).toHaveLength(1)
        expect(stamper.calls[0]).toEqual({
            policy: STAMP_POLICY.VISUAL_STAMP,
            content: {
                verificationUrl: `https://verificacion.redisbe.com/${originalHash}`,
                transactionHash: document.original.transactionHash,
                registeredAt: NOW,
            },
        })
    })

    it('GIVEN a DocMDP level 1 PDF WHEN registering THEN registers only the hash and leaves the PDF untouched', async () => {
        inspector.signatureState = PDF_SIGNATURE_STATE.DOCMDP_NO_CHANGES

        const { document, stampedPdf, warnings } = await useCase.execute({
            fileName: 'certified.pdf',
            pdf: PDF,
        })

        expect(warnings).toEqual([REGISTER_EVIDENCE_WARNING.DOCMDP_NO_CHANGES])
        expect(stampedPdf).toBeNull()
        expect(stamper.calls).toHaveLength(0)
        expect(ledger.submissions).toHaveLength(1)
        expect(document.original.status).toBe(REGISTRATION_STATUS.REGISTERED)
        expect(document.stamped).toBeNull()
        expect(document.stampStatus).toBe(STAMP_STATUS.SKIPPED)
        expect(document.stampSkipReason).toBe(STAMP_SKIP_REASON.HASH_ONLY_POLICY)
    })

    it('GIVEN a DocMDP level 2 PDF WHEN registering THEN registers only the hash: P=2 forbids annotations', async () => {
        inspector.signatureState = PDF_SIGNATURE_STATE.DOCMDP_FORM_FILLING

        const { document, stampedPdf, warnings } = await useCase.execute({ fileName: 'form.pdf', pdf: PDF })

        expect(warnings).toEqual([REGISTER_EVIDENCE_WARNING.DOCMDP_FORBIDS_ANNOTATIONS])
        expect(stampedPdf).toBeNull()
        expect(stamper.calls).toHaveLength(0)
        expect(ledger.submissions).toHaveLength(1)
        expect(document.stampSkipReason).toBe(STAMP_SKIP_REASON.DOCMDP_FORBIDS_ANNOTATIONS)
    })

    it('GIVEN a PDF whose signature locks it at level 2 WHEN registering THEN registers only the hash: the lock forbids annotations', async () => {
        inspector.signatureState = PDF_SIGNATURE_STATE.LOCKED_FORM_FILLING

        const { document, stampedPdf, warnings } = await useCase.execute({ fileName: 'locked.pdf', pdf: PDF })

        expect(warnings).toEqual([REGISTER_EVIDENCE_WARNING.DOCMDP_FORBIDS_ANNOTATIONS])
        expect(stampedPdf).toBeNull()
        expect(stamper.calls).toHaveLength(0)
        expect(document.stampSkipReason).toBe(STAMP_SKIP_REASON.DOCMDP_FORBIDS_ANNOTATIONS)
    })

    it('GIVEN the uploaded file is this entity\'s stamped copy on-chain WHEN registering it as an original THEN sends nothing and does not stamp it again', async () => {
        const parentHash = hasher.sha256(new TextEncoder().encode('the original'))
        ledger.seed(originalHash, { transactionHash: `0x${'e'.repeat(64)}`, blockNumber: 42n, registeredAt: new Date('2026-01-01T00:00:00Z'), signer: FAKE_SIGNER, parentHash })

        const { document, stampedPdf, warnings } = await useCase.execute({ fileName: 'contrato-sellado.pdf', pdf: PDF })

        expect(ledger.submissions).toEqual([])
        expect(stamper.calls).toHaveLength(0)
        expect(stampedPdf).toBeNull()
        expect(warnings).toEqual([REGISTER_EVIDENCE_WARNING.ALREADY_STAMPED_COPY])
        expect(document.stampSkipReason).toBe(STAMP_SKIP_REASON.ALREADY_STAMPED_COPY)
        expect(document.original.alreadyRegistered).toBe(true)
        expect(document.original.parentHash).toBe(parentHash)
        expect(document.original.inclusion).not.toHaveProperty('parentHash')
    })

    it('GIVEN the same PDF uploaded twice WHEN registering again THEN returns the stored record without any transaction', async () => {
        await useCase.execute({ fileName: 'contract.pdf', pdf: PDF })
        const sent = ledger.submissions.length

        const { warnings } = await useCase.execute({ fileName: 'contract (copy).pdf', pdf: PDF })

        expect(warnings).toEqual([REGISTER_EVIDENCE_WARNING.ALREADY_PROCESSED])
        expect(ledger.submissions).toHaveLength(sent)
    })

    it('GIVEN no free space on the last page WHEN the stamper appends a page THEN registers the stamped PDF and warns', async () => {
        stamper.outcome = STAMP_OUTCOME.APPENDED_PAGE

        const { document, stampedPdf, warnings } = await useCase.execute({ fileName: 'full.pdf', pdf: PDF })

        expect(warnings).toEqual([REGISTER_EVIDENCE_WARNING.STAMP_ON_APPENDED_PAGE])
        expect(stampedPdf).not.toBeNull()
        expect(document.stamped?.status).toBe(REGISTRATION_STATUS.REGISTERED)
    })

    it('GIVEN no free space and a certified PDF WHEN the stamper cannot stamp THEN keeps only the original registration', async () => {
        inspector.signatureState = PDF_SIGNATURE_STATE.DOCMDP_ANNOTATIONS
        stamper.outcome = STAMP_OUTCOME.NO_FREE_SPACE

        const { document, stampedPdf, warnings } = await useCase.execute({ fileName: 'certified.pdf', pdf: PDF })

        expect(warnings).toEqual([REGISTER_EVIDENCE_WARNING.NO_FREE_SPACE_FOR_STAMP])
        expect(stampedPdf).toBeNull()
        expect(document.original.status).toBe(REGISTRATION_STATUS.REGISTERED)
        expect(document.stamped).toBeNull()
        expect(document.stampSkipReason).toBe(STAMP_SKIP_REASON.NO_FREE_SPACE)
        expect(ledger.submissions).toHaveLength(1)
    })

    it('GIVEN the original already on-chain for this issuer WHEN registering THEN sends no transaction for it and reuses its block data', async () => {
        const existing = {
            transactionHash: `0x${'e'.repeat(64)}`,
            blockNumber: 42n,
            registeredAt: new Date('2026-01-01T00:00:00Z'),
            signer: `0x${'b'.repeat(40)}`,
        }
        ledger.seed(originalHash, existing)

        const { document } = await useCase.execute({
            fileName: 'contract.pdf',
            pdf: PDF,
        })

        expect(ledger.submissions.map((s) => s.parentHash)).toEqual([originalHash])
        expect(document.original.alreadyRegistered).toBe(true)
        expect(document.original.inclusion).toEqual(existing)
        expect(stamper.calls[0]?.content.registeredAt).toEqual(existing.registeredAt)
    })

    it('GIVEN inclusion times out WHEN registering THEN keeps the original pending with its tx and does not stamp', async () => {
        ledger.outcomes.push(INCLUSION_OUTCOME.TIMED_OUT)

        const { document, stampedPdf, warnings } = await useCase.execute({
            fileName: 'contract.pdf',
            pdf: PDF,
        })

        expect(document.original.status).toBe(REGISTRATION_STATUS.PENDING)
        expect(document.original.transactionHash).not.toBeNull()
        expect(document.original.lastError).toBe('Inclusion timed out')
        expect(stampedPdf).toBeNull()
        expect(warnings).toEqual([REGISTER_EVIDENCE_WARNING.ORIGINAL_NOT_REGISTERED])
    })

    it('GIVEN the transaction reverts WHEN registering THEN marks the original failed with the reason', async () => {
        ledger.outcomes.push(INCLUSION_OUTCOME.REVERTED)

        const { document, stampedPdf, warnings } = await useCase.execute({
            fileName: 'contract.pdf',
            pdf: PDF,
        })

        expect(document.original.status).toBe(REGISTRATION_STATUS.FAILED)
        expect(document.original.lastError).toBe('RelationshipNotActive')
        expect(stampedPdf).toBeNull()
        // A failure is never retried automatically: the warning must not promise a stamp.
        expect(warnings).toEqual([REGISTER_EVIDENCE_WARNING.ORIGINAL_FAILED])
    })

    it('GIVEN the transaction cannot be sent WHEN registering THEN marks failed without counting an attempt', async () => {
        ledger.submitError = new Error('RPC unreachable')

        const { document } = await useCase.execute({
            fileName: 'contract.pdf',
            pdf: PDF,
        })

        expect(document.original.status).toBe(REGISTRATION_STATUS.FAILED)
        expect(document.original.lastError).toBe('RPC unreachable')
        expect(document.original.attempts).toBe(0)
        expect(document.original.transactionHash).toBeNull()
    })

    it('GIVEN the node is lost after sending WHEN awaiting inclusion THEN keeps the registration pending instead of failing the upload', async () => {
        ledger.awaitError = new Error('socket hang up')

        const { document, stampedPdf, warnings } = await useCase.execute({ fileName: 'contract.pdf', pdf: PDF })

        expect(document.original.status).toBe(REGISTRATION_STATUS.PENDING)
        expect(document.original.transactionHash).not.toBeNull()
        expect(document.original.lastError).toBe('Inclusion unknown: socket hang up')
        expect(stampedPdf).toBeNull()
        expect(warnings).toEqual([REGISTER_EVIDENCE_WARNING.ORIGINAL_NOT_REGISTERED])
    })

    it('GIVEN the ledger cannot be queried WHEN registering THEN keeps a draft for the retry job without failing the upload', async () => {
        ledger.failingLookups.add(originalHash)

        const { document, stampedPdf, warnings } = await useCase.execute({
            fileName: 'contract.pdf',
            pdf: PDF,
        })

        expect(document.original.status).toBe(REGISTRATION_STATUS.DRAFT)
        expect(document.original.lastError).toBe('Ledger unavailable: RPC error')
        expect(ledger.submissions).toHaveLength(0)
        expect(stampedPdf).toBeNull()
        expect(warnings).toEqual([REGISTER_EVIDENCE_WARNING.ORIGINAL_NOT_REGISTERED])
    })

    it('GIVEN a sent transaction WHEN awaiting inclusion THEN its hash is persisted before the outcome is known', async () => {
        await useCase.execute({ fileName: 'contract.pdf', pdf: PDF })

        const pendingSnapshot = repository.history.find(
            (snapshot) => snapshot.original.status === REGISTRATION_STATUS.PENDING
        )
        expect(pendingSnapshot?.original.transactionHash).toBe(
            `0x${'1'.padStart(64, '0')}`
        )
    })

    it('GIVEN a file already processed by Stamp WHEN registering again THEN returns the stored record without new transactions', async () => {
        const first = await useCase.execute({ fileName: 'contract.pdf', pdf: PDF })
        const submissionsAfterFirst = ledger.submissions.length

        const second = await useCase.execute({ fileName: 'copy.pdf', pdf: PDF })

        expect(second.warnings).toEqual([REGISTER_EVIDENCE_WARNING.ALREADY_PROCESSED])
        expect(second.document).toEqual(first.document)
        expect(ledger.submissions).toHaveLength(submissionsAfterFirst)
    })
})
