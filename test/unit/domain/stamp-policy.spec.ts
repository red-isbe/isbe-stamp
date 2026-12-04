import { describe, expect, it } from 'vitest'
import {
    PDF_SIGNATURE_STATE,
    STAMP_POLICY,
    decideStampPolicy,
    type PdfSignatureState,
    type StampPolicy,
} from '../../../src/domain/stamp-policy.js'

describe('decideStampPolicy', () => {
    const cases: Array<[PdfSignatureState, StampPolicy]> = [
        [PDF_SIGNATURE_STATE.UNSIGNED, STAMP_POLICY.VISUAL_STAMP],
        [PDF_SIGNATURE_STATE.SIGNED_WITHOUT_DOCMDP, STAMP_POLICY.VISUAL_STAMP],
        [PDF_SIGNATURE_STATE.DOCMDP_NO_CHANGES, STAMP_POLICY.HASH_ONLY],
        // P=2 permits form filling and signing, not annotations: the signature is preserved.
        [PDF_SIGNATURE_STATE.DOCMDP_FORM_FILLING, STAMP_POLICY.HASH_ONLY],
        [
            PDF_SIGNATURE_STATE.DOCMDP_ANNOTATIONS,
            STAMP_POLICY.VISUAL_STAMP_AS_ANNOTATION,
        ],
        // A signature lock sets the same levels as a certification.
        [PDF_SIGNATURE_STATE.LOCKED_NO_CHANGES, STAMP_POLICY.HASH_ONLY],
        [PDF_SIGNATURE_STATE.LOCKED_FORM_FILLING, STAMP_POLICY.HASH_ONLY],
        [PDF_SIGNATURE_STATE.LOCKED_ANNOTATIONS, STAMP_POLICY.VISUAL_STAMP_AS_ANNOTATION],
    ]

    it.each(cases)('GIVEN %s WHEN deciding THEN applies %s', (state, policy) => {
        expect(decideStampPolicy(state)).toBe(policy)
    })
})
