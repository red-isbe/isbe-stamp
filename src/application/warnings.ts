export const REGISTER_EVIDENCE_WARNING = {
    /** Same file already processed by this instance; the stored record is returned. */
    ALREADY_PROCESSED: 'already-processed',
    /** P=1 (DocMDP or a signature lock): hash registered, PDF left untouched (no visual stamp). */
    DOCMDP_NO_CHANGES: 'docmdp-no-changes',
    /** P=2 (DocMDP or a signature lock): annotations not permitted, hash registered and the signature preserved. */
    DOCMDP_FORBIDS_ANNOTATIONS: 'docmdp-forbids-annotations',
    /** The file is this entity's stamped copy already on-chain: it is not stamped again. */
    ALREADY_STAMPED_COPY: 'already-stamped-copy',
    /** The PDF already had an ISBE stamp and the operator chose to keep it as the only one. */
    PRIOR_STAMP_KEPT: 'prior-stamp-kept',
    /** Original not confirmed in a block yet; the retry job will stamp it once confirmed. */
    ORIGINAL_NOT_REGISTERED: 'original-not-registered',
    /** Original registration failed: nothing is stamped until the operator retries it. */
    ORIGINAL_FAILED: 'original-failed',
    /** No free space on the last page: the stamp went to an appended final page. */
    STAMP_ON_APPENDED_PAGE: 'stamp-on-appended-page',
    /** No free space and the certification or lock forbids adding a page: hash registered only. */
    NO_FREE_SPACE_FOR_STAMP: 'no-free-space-for-stamp',
    /** Stamped PDF generated but its hash is not confirmed yet: delivered once it is. */
    STAMPED_NOT_REGISTERED: 'stamped-not-registered',
    /** Stamped PDF registration failed: not delivered until the operator retries it. */
    STAMPED_FAILED: 'stamped-failed',
    /** The original PDF is no longer in the document store, so it cannot be stamped. */
    ORIGINAL_DOCUMENT_MISSING: 'original-document-missing',
} as const

export type RegisterEvidenceWarning =
    (typeof REGISTER_EVIDENCE_WARNING)[keyof typeof REGISTER_EVIDENCE_WARNING]
