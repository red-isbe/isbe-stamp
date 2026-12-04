import { beforeEach, describe, expect, it } from 'vitest'
import {
    PriorStampDetectedError,
    REGISTER_EVIDENCE_WARNING,
    RegisterEvidence,
    STAMP_MODE,
} from '../../src/application/register-evidence.js'
import { REGISTRATION_STATUS, STAMP_SKIP_REASON } from '../../src/domain/evidence.js'
import { NodeSha256Hasher } from '../../src/infrastructure/crypto/node-sha256-hasher.js'
import { IncrementalPdfStamper } from '../../src/infrastructure/pdf/incremental-pdf-stamper.js'
import { PdfSignatureInspector } from '../../src/infrastructure/pdf/pdf-signature-inspector.js'
import { PdfStampMarkerReader } from '../../src/infrastructure/pdf/stamp-marker-reader.js'
import {
    FakeLedger,
    FixedClock,
    InMemoryEvidenceRepository,
    InMemoryDocumentStore,
    SequentialIds,
} from '../support/fakes.js'
import { APPROVAL_SIGNATURE, DOCMDP_WITHOUT_P, LOCK_IN, buildPdf } from '../support/pdf-fixtures.js'

describe('RegisterEvidence with real PDF adapters', () => {
    const hasher = new NodeSha256Hasher()
    let ledger: FakeLedger
    let useCase: RegisterEvidence

    beforeEach(() => {
        const clock = new FixedClock(new Date('2026-10-05T10:00:00Z'))
        ledger = new FakeLedger(clock)
        useCase = new RegisterEvidence(
            {
                ledger,
                repository: new InMemoryEvidenceRepository(),
                inspector: new PdfSignatureInspector(),
                markers: new PdfStampMarkerReader(),
                stamper: new IncrementalPdfStamper(),
                hasher,
                clock,
                ids: new SequentialIds(),
                documents: new InMemoryDocumentStore(),
            },
            { verificationBaseUrl: () => 'https://verificacion.redisbe.com', inclusionTimeoutMs: 1_000, maxAttempts: 3, retryBaseDelayMs: 60_000, retryMaxDelayMs: 600_000 }
        )
    })

    it('GIVEN an unsigned PDF WHEN registering THEN returns a stamped PDF extending the original and chains both hashes', async () => {
        const pdf = await buildPdf({ withContent: true })

        const { document, stampedPdf } = await useCase.execute({ fileName: 'contract.pdf', pdf })

        expect(stampedPdf).not.toBeNull()
        expect(Buffer.from(stampedPdf!.subarray(0, pdf.length)).equals(Buffer.from(pdf))).toBe(true)
        expect(document.stamped?.hash).toBe(hasher.sha256(stampedPdf!))
        expect(document.stamped?.parentHash).toBe(hasher.sha256(pdf))
        expect(document.stamped?.status).toBe(REGISTRATION_STATUS.REGISTERED)
    })

    it('GIVEN a DocMDP P=1 PDF WHEN registering THEN registers only the original hash', async () => {
        const pdf = await buildPdf({ docMdp: 1 })

        const { document, stampedPdf, warnings } = await useCase.execute({ fileName: 'certified.pdf', pdf })

        expect(stampedPdf).toBeNull()
        expect(warnings).toEqual([REGISTER_EVIDENCE_WARNING.DOCMDP_NO_CHANGES])
        expect(ledger.submissions).toEqual([{ hash: hasher.sha256(pdf), parentHash: null, nonce: 0, replaced: null }])
        expect(document.stamped).toBeNull()
    })

    it('GIVEN a DocMDP P=2 PDF WHEN registering THEN preserves the certification: original hash only, no annotation added', async () => {
        const pdf = await buildPdf({ docMdp: 2 })

        const { document, stampedPdf, warnings } = await useCase.execute({ fileName: 'form.pdf', pdf })

        expect(stampedPdf).toBeNull()
        expect(warnings).toEqual([REGISTER_EVIDENCE_WARNING.DOCMDP_FORBIDS_ANNOTATIONS])
        expect(document.stampSkipReason).toBe(STAMP_SKIP_REASON.DOCMDP_FORBIDS_ANNOTATIONS)
        expect(ledger.submissions).toHaveLength(1)
    })

    it('GIVEN a DocMDP P=2 PDF without /P WHEN registering THEN treats it as P=2 (the ISO default) and does not stamp', async () => {
        const pdf = await buildPdf({ docMdp: DOCMDP_WITHOUT_P })

        const { stampedPdf, document } = await useCase.execute({ fileName: 'form.pdf', pdf })

        expect(stampedPdf).toBeNull()
        expect(document.stampSkipReason).toBe(STAMP_SKIP_REASON.DOCMDP_FORBIDS_ANNOTATIONS)
    })

    it('GIVEN a DocMDP P=3 PDF WHEN registering THEN stamps as an annotation keeping every signed byte', async () => {
        const pdf = await buildPdf({ docMdp: 3, withContent: true })

        const { stampedPdf, document } = await useCase.execute({ fileName: 'annotations.pdf', pdf })

        expect(stampedPdf).not.toBeNull()
        expect(Buffer.from(stampedPdf!.subarray(0, pdf.length)).equals(Buffer.from(pdf))).toBe(true)
        expect(document.stamped?.parentHash).toBe(hasher.sha256(pdf))
    })

    it('GIVEN a PDF signed and locked against changes (Acrobat «lock document after signing») WHEN registering THEN registers only the original hash', async () => {
        const pdf = await buildPdf({ signatureLock: { p: 1, in: LOCK_IN.FIELD }, withContent: true })

        const { document, stampedPdf, warnings } = await useCase.execute({ fileName: 'locked.pdf', pdf })

        expect(stampedPdf).toBeNull()
        expect(warnings).toEqual([REGISTER_EVIDENCE_WARNING.DOCMDP_NO_CHANGES])
        expect(document.stampSkipReason).toBe(STAMP_SKIP_REASON.HASH_ONLY_POLICY)
        expect(ledger.submissions).toHaveLength(1)
    })

    it('GIVEN a signed PDF whose lock covers form fields only WHEN registering THEN stamps it as before', async () => {
        const pdf = await buildPdf({ signatureLock: { in: LOCK_IN.FIELD }, withContent: true })

        const { stampedPdf } = await useCase.execute({ fileName: 'fields-locked.pdf', pdf })

        expect(stampedPdf).not.toBeNull()
        expect(Buffer.from(stampedPdf!.subarray(0, pdf.length)).equals(Buffer.from(pdf))).toBe(true)
    })

    it('GIVEN an approval-signed PDF WHEN registering THEN the stamp is an incremental update after the signed bytes', async () => {
        const pdf = await buildPdf({ approvalSignature: APPROVAL_SIGNATURE.FLAT, withContent: true })

        const { stampedPdf } = await useCase.execute({ fileName: 'signed.pdf', pdf })

        expect(Buffer.from(stampedPdf!.subarray(0, pdf.length)).equals(Buffer.from(pdf))).toBe(true)
    })

    it('GIVEN a PDF stamped by an ISBE Stamp instance WHEN registering without a decision THEN stops before storing or sending anything', async () => {
        const first = await useCase.execute({ fileName: 'contract.pdf', pdf: await buildPdf({ withContent: true }) })
        const stampedPdf = first.stampedPdf as Uint8Array
        const other = fresh()
        const sent = other.ledger.submissions.length

        await expect(other.useCase.execute({ fileName: 'sellado.pdf', pdf: stampedPdf })).rejects.toBeInstanceOf(PriorStampDetectedError)
        expect(other.ledger.submissions).toHaveLength(sent)
        expect(await other.repository.findByHash(hasher.sha256(stampedPdf))).toBeNull()
    })

    it('GIVEN a stamped PDF and the operator keeps its stamp WHEN registering THEN registers its hash once without a second stamp', async () => {
        const { stampedPdf } = await useCase.execute({ fileName: 'contract.pdf', pdf: await buildPdf({ withContent: true }) })
        const other = fresh()

        const { document, warnings } = await other.useCase.execute({ fileName: 'sellado.pdf', pdf: stampedPdf as Uint8Array, stampMode: STAMP_MODE.KEEP_EXISTING })

        expect(warnings).toEqual([REGISTER_EVIDENCE_WARNING.PRIOR_STAMP_KEPT])
        expect(document.stamped).toBeNull()
        expect(other.ledger.submissions).toEqual([{ hash: hasher.sha256(stampedPdf as Uint8Array), parentHash: null, nonce: 0, replaced: null }])
    })

    it('GIVEN a stamped PDF and the operator adds another stamp WHEN registering THEN chains the new stamp to that file', async () => {
        const { stampedPdf } = await useCase.execute({ fileName: 'contract.pdf', pdf: await buildPdf({ withContent: true }) })
        const other = fresh()

        const { stampedPdf: twice, document } = await other.useCase.execute({ fileName: 'sellado.pdf', pdf: stampedPdf as Uint8Array, stampMode: STAMP_MODE.ADD_ANOTHER })

        expect(twice).not.toBeNull()
        expect(document.stamped?.parentHash).toBe(hasher.sha256(stampedPdf as Uint8Array))
    })

    /** A second instance (another entity, another local record) receiving the same files. */
    function fresh() {
        const clock = new FixedClock(new Date('2026-10-06T10:00:00Z'))
        const otherLedger = new FakeLedger(clock)
        otherLedger.issuerDid = 'did:isbe:uc-dev:z1Other'
        const repository = new InMemoryEvidenceRepository()
        const otherUseCase = new RegisterEvidence(
            {
                ledger: otherLedger,
                repository,
                inspector: new PdfSignatureInspector(),
                markers: new PdfStampMarkerReader(),
                stamper: new IncrementalPdfStamper(),
                hasher,
                clock,
                ids: new SequentialIds(),
                documents: new InMemoryDocumentStore(),
            },
            { verificationBaseUrl: () => 'https://verificacion.redisbe.com', inclusionTimeoutMs: 1_000, maxAttempts: 3, retryBaseDelayMs: 60_000, retryMaxDelayMs: 600_000 }
        )
        return { ledger: otherLedger, repository, useCase: otherUseCase }
    }
})
