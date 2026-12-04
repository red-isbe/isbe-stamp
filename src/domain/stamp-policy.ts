/**
 * Prior signature state of the uploaded PDF.
 * DocMDP levels follow ISO 32000: P=1 no changes, P=2 form filling and signing,
 * P=3 form filling, signing and annotations. A signed approval signature can set the same
 * levels by locking the document (ISO 32000-2 §12.7.5.5, /P in its field's /Lock), as
 * Acrobat does for «lock document after signing»: those are the LOCKED_* states. When both
 * apply, the inspector reports the most restrictive one.
 */
export const PDF_SIGNATURE_STATE = {
    UNSIGNED: 'unsigned',
    SIGNED_WITHOUT_DOCMDP: 'signed-without-docmdp',
    DOCMDP_NO_CHANGES: 'docmdp-1',
    DOCMDP_FORM_FILLING: 'docmdp-2',
    DOCMDP_ANNOTATIONS: 'docmdp-3',
    LOCKED_NO_CHANGES: 'locked-1',
    LOCKED_FORM_FILLING: 'locked-2',
    LOCKED_ANNOTATIONS: 'locked-3',
} as const

export type PdfSignatureState =
    (typeof PDF_SIGNATURE_STATE)[keyof typeof PDF_SIGNATURE_STATE]

export const STAMP_POLICY = {
    /** Visual stamp appended as an incremental update. */
    VISUAL_STAMP: 'visual-stamp',
    /** Visual stamp appended as a permitted annotation, preserving certification. */
    VISUAL_STAMP_AS_ANNOTATION: 'visual-stamp-as-annotation',
    /** Only the original hash is registered; the PDF is not modified. */
    HASH_ONLY: 'hash-only',
} as const

export type StampPolicy = (typeof STAMP_POLICY)[keyof typeof STAMP_POLICY]

export type VisualStampPolicy = Exclude<
    StampPolicy,
    typeof STAMP_POLICY.HASH_ONLY
>

export function isVisualStampPolicy(
    policy: StampPolicy
): policy is VisualStampPolicy {
    return policy !== STAMP_POLICY.HASH_ONLY
}

/**
 * Stamping rules from the functional specification, restricted to what the certification
 * really permits (ISO 32000-1 §12.8.2.2):
 * The same rules apply to the levels an approval signature sets when it locks the document.
 * - P=1 forbids any change: only the original hash is registered.
 * - P=2 permits form filling and signing, but not annotations. The spec's table stamps it
 *   «as an annotation», yet any annotation added after certification makes validators
 *   (Adobe, DSS) report the certification as broken, so the signature is preserved and only
 *   the original hash is registered.
 * - P=3 permits annotations: the stamp goes as one.
 * - Signed PDFs without certification (no DocMDP) are stamped incrementally: signatures
 *   still verify, but validators show changes after signing.
 */
export function decideStampPolicy(state: PdfSignatureState): StampPolicy {
    switch (state) {
        case PDF_SIGNATURE_STATE.UNSIGNED:
        case PDF_SIGNATURE_STATE.SIGNED_WITHOUT_DOCMDP:
            return STAMP_POLICY.VISUAL_STAMP
        case PDF_SIGNATURE_STATE.DOCMDP_ANNOTATIONS:
        case PDF_SIGNATURE_STATE.LOCKED_ANNOTATIONS:
            return STAMP_POLICY.VISUAL_STAMP_AS_ANNOTATION
        case PDF_SIGNATURE_STATE.DOCMDP_NO_CHANGES:
        case PDF_SIGNATURE_STATE.DOCMDP_FORM_FILLING:
        case PDF_SIGNATURE_STATE.LOCKED_NO_CHANGES:
        case PDF_SIGNATURE_STATE.LOCKED_FORM_FILLING:
            return STAMP_POLICY.HASH_ONLY
    }
}
