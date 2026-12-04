import { describe, expect, it } from 'vitest'
import { UnsupportedDocumentError } from '../../../src/domain/errors.js'
import {
    PDF_SIGNATURE_STATE,
    type PdfSignatureState,
} from '../../../src/domain/stamp-policy.js'
import { PdfSignatureInspector } from '../../../src/infrastructure/pdf/pdf-signature-inspector.js'
import {
    APPROVAL_SIGNATURE,
    DOCMDP_WITHOUT_P,
    LOCK_IN,
    PDF_VERSION,
    buildPdf,
    type PdfFixtureOptions,
} from '../../support/pdf-fixtures.js'

describe('PdfSignatureInspector', () => {
    const inspector = new PdfSignatureInspector()

    const cases: Array<[string, PdfFixtureOptions, PdfSignatureState]> = [
        ['an unsigned PDF', {}, PDF_SIGNATURE_STATE.UNSIGNED],
        ['an unsigned PDF 1.4', { version: PDF_VERSION.V1_4 }, PDF_SIGNATURE_STATE.UNSIGNED],
        ['DocMDP P=1', { docMdp: 1 }, PDF_SIGNATURE_STATE.DOCMDP_NO_CHANGES],
        ['DocMDP P=2', { docMdp: 2 }, PDF_SIGNATURE_STATE.DOCMDP_FORM_FILLING],
        ['DocMDP P=3', { docMdp: 3 }, PDF_SIGNATURE_STATE.DOCMDP_ANNOTATIONS],
        ['DocMDP without /P (defaults to 2)', { docMdp: DOCMDP_WITHOUT_P }, PDF_SIGNATURE_STATE.DOCMDP_FORM_FILLING],
        ['an approval signature', { approvalSignature: APPROVAL_SIGNATURE.FLAT }, PDF_SIGNATURE_STATE.SIGNED_WITHOUT_DOCMDP],
        ['a signed kid inheriting /FT', { approvalSignature: APPROVAL_SIGNATURE.INHERITED }, PDF_SIGNATURE_STATE.SIGNED_WITHOUT_DOCMDP],
        ['DocMDP plus approval signature', { docMdp: 1, approvalSignature: APPROVAL_SIGNATURE.FLAT }, PDF_SIGNATURE_STATE.DOCMDP_NO_CHANGES],
        ['a signature locking the document (P=1 in /Lock)', { signatureLock: { p: 1, in: LOCK_IN.FIELD } }, PDF_SIGNATURE_STATE.LOCKED_NO_CHANGES],
        ['a signature lock P=2', { signatureLock: { p: 2, in: LOCK_IN.FIELD } }, PDF_SIGNATURE_STATE.LOCKED_FORM_FILLING],
        ['a signature lock P=3', { signatureLock: { p: 3, in: LOCK_IN.FIELD } }, PDF_SIGNATURE_STATE.LOCKED_ANNOTATIONS],
        ['a lock written as a FieldMDP reference', { signatureLock: { p: 1, in: LOCK_IN.REFERENCE } }, PDF_SIGNATURE_STATE.LOCKED_NO_CHANGES],
        ['a lock on the parent of a signed kid', { approvalSignature: APPROVAL_SIGNATURE.INHERITED, signatureLock: { p: 1, in: LOCK_IN.FIELD } }, PDF_SIGNATURE_STATE.LOCKED_NO_CHANGES],
        // Without /P the lock covers form fields only: annotations stay allowed.
        ['a field-only lock (no /P)', { signatureLock: { in: LOCK_IN.FIELD } }, PDF_SIGNATURE_STATE.SIGNED_WITHOUT_DOCMDP],
        ['a field-only FieldMDP reference (no /P)', { signatureLock: { in: LOCK_IN.REFERENCE } }, PDF_SIGNATURE_STATE.SIGNED_WITHOUT_DOCMDP],
        // A lock only applies once its field is signed.
        ['a lock on an unsigned field', { signatureLock: { p: 1, in: LOCK_IN.FIELD, unsigned: true } }, PDF_SIGNATURE_STATE.UNSIGNED],
        ['an unknown lock level', { signatureLock: { p: 7, in: LOCK_IN.FIELD } }, PDF_SIGNATURE_STATE.LOCKED_NO_CHANGES],
        ['DocMDP P=3 and a stricter lock P=1', { docMdp: 3, signatureLock: { p: 1, in: LOCK_IN.FIELD } }, PDF_SIGNATURE_STATE.LOCKED_NO_CHANGES],
        ['DocMDP P=1 and a looser lock P=3', { docMdp: 1, signatureLock: { p: 3, in: LOCK_IN.FIELD } }, PDF_SIGNATURE_STATE.DOCMDP_NO_CHANGES],
        ['DocMDP P=2 and a lock P=2', { docMdp: 2, signatureLock: { p: 2, in: LOCK_IN.FIELD } }, PDF_SIGNATURE_STATE.DOCMDP_FORM_FILLING],
        // An unknown certification level is the strictest, never looser than a known lock.
        ['an unknown DocMDP level and a lock P=3', { docMdp: 9, signatureLock: { p: 3, in: LOCK_IN.FIELD } }, PDF_SIGNATURE_STATE.DOCMDP_NO_CHANGES],
    ]

    it.each(cases)('GIVEN %s WHEN inspecting THEN detects %s', async (_, options, expected) => {
        const { signatureState } = await inspector.inspect(await buildPdf(options))

        expect(signatureState).toBe(expected)
    })

    it('GIVEN bytes that are not a PDF WHEN inspecting THEN throws UnsupportedDocumentError', async () => {
        await expect(inspector.inspect(new TextEncoder().encode('not a pdf'))).rejects.toBeInstanceOf(
            UnsupportedDocumentError
        )
    })
})
