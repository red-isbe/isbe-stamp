import {
    REGISTRATION_KIND,
    STAMP_SKIP_REASON,
    STAMP_STATUS,
    draftRegistration,
    type EvidenceDocument,
    type StampSkipReason,
} from '../domain/evidence.js'
import { PDF_SIGNATURE_STATE, decideStampPolicy, isVisualStampPolicy, type PdfSignatureState } from '../domain/stamp-policy.js'
import {
    EvidenceRegistrar,
    type EvidenceRegistrarDependencies,
    type EvidenceRegistrarSettings,
} from './evidence-registrar.js'
import type { PdfInspector, StampMarker, StampMarkerReader } from './ports/pdf.js'
import type { IdGenerator } from './ports/system.js'
import { REGISTER_EVIDENCE_WARNING, type RegisterEvidenceWarning } from './warnings.js'

export { buildVerificationUrl } from './evidence-registrar.js'
export { REGISTER_EVIDENCE_WARNING, type RegisterEvidenceWarning } from './warnings.js'

/**
 * What to do when the PDF already carries an ISBE stamp. There is no functional decision on
 * re-stamping yet, so nothing is decided for the operator: AUTO stops and asks, and the
 * operator chooses one of the other two.
 */
export const STAMP_MODE = {
    /** Stamp unless a prior ISBE stamp is found; then stop with PriorStampDetectedError. */
    AUTO: 'auto',
    /** Add another stamp even though the PDF already carries one. */
    ADD_ANOTHER: 'add-another',
    /** Register the hash and keep the PDF as it is, with its existing stamp. */
    KEEP_EXISTING: 'keep-existing',
} as const

export type StampMode = (typeof STAMP_MODE)[keyof typeof STAMP_MODE]

export interface RegisterEvidenceInput {
    fileName: string
    pdf: Uint8Array
    /** Defaults to AUTO. */
    stampMode?: StampMode
}

export interface RegisterEvidenceOutput {
    document: EvidenceDocument
    /** Stamped PDF to hand back to the user; null when no stamp was produced. */
    stampedPdf: Uint8Array | null
    warnings: RegisterEvidenceWarning[]
}

export type RegisterEvidenceSettings = EvidenceRegistrarSettings

export interface RegisterEvidenceDependencies extends EvidenceRegistrarDependencies {
    inspector: PdfInspector
    ids: IdGenerator
    /** Finds prior ISBE stamps; without it no detection is made. */
    markers?: StampMarkerReader
}

/**
 * The PDF already carries an ISBE stamp and the operator did not say what to do. Nothing was
 * stored or sent: the operator retries with STAMP_MODE.ADD_ANOTHER or KEEP_EXISTING.
 */
export class PriorStampDetectedError extends Error {
    constructor(readonly markers: StampMarker[]) {
        super(`The PDF already carries ${markers.length} ISBE stamp(s)`)
        this.name = 'PriorStampDetectedError'
    }
}

/** Why a document whose policy forbids the visual stamp is registered without one. */
function hashOnlyReason(state: PdfSignatureState): StampSkipReason {
    return state === PDF_SIGNATURE_STATE.DOCMDP_FORM_FILLING || state === PDF_SIGNATURE_STATE.LOCKED_FORM_FILLING
        ? STAMP_SKIP_REASON.DOCMDP_FORBIDS_ANNOTATIONS
        : STAMP_SKIP_REASON.HASH_ONLY_POLICY
}

/**
 * Registers a PDF as evidence: original hash, visual stamp as incremental update
 * and stamped hash chained to the original through parentHash. Only hashes leave Stamp.
 */
export class RegisterEvidence {
    private readonly registrar: EvidenceRegistrar

    constructor(
        private readonly deps: RegisterEvidenceDependencies,
        settings: RegisterEvidenceSettings
    ) {
        this.registrar = new EvidenceRegistrar(deps, settings)
    }

    async execute(input: RegisterEvidenceInput): Promise<RegisterEvidenceOutput> {
        const { documents, hasher, inspector, repository } = this.deps
        const stampMode = input.stampMode ?? STAMP_MODE.AUTO
        const originalHash = hasher.sha256(input.pdf)

        const processed = await repository.findByHash(originalHash)
        if (processed !== null) {
            return {
                document: processed,
                stampedPdf: null,
                warnings: [REGISTER_EVIDENCE_WARNING.ALREADY_PROCESSED],
            }
        }

        const { signatureState } = await inspector.inspect(input.pdf)
        const stampPolicy = decideStampPolicy(signatureState)
        let skipReason: StampSkipReason | null = isVisualStampPolicy(stampPolicy) ? null : hashOnlyReason(signatureState)
        if (skipReason === null && stampMode !== STAMP_MODE.ADD_ANOTHER && this.deps.markers !== undefined) {
            const { markers } = await this.deps.markers.read(input.pdf)
            if (markers.length > 0) {
                if (stampMode === STAMP_MODE.AUTO) throw new PriorStampDetectedError(markers)
                skipReason = STAMP_SKIP_REASON.PRIOR_STAMP_KEPT
            }
        }
        const document: EvidenceDocument = {
            id: this.deps.ids.next(),
            fileName: input.fileName,
            issuerDid: this.deps.ledger.issuerDid,
            issuerAccount: this.deps.ledger.issuerAccount,
            signatureState,
            stampPolicy,
            stampStatus: skipReason === null ? STAMP_STATUS.PENDING : STAMP_STATUS.SKIPPED,
            stampSkipReason: skipReason,
            original: draftRegistration(REGISTRATION_KIND.ORIGINAL, originalHash),
            stamped: null,
            createdAt: this.deps.clock.now(),
        }
        // Kept locally so a pending original can still be stamped later.
        await documents.save(originalHash, input.pdf)
        await repository.save(document)

        const registered = await this.registrar.register(document, REGISTRATION_KIND.ORIGINAL)
        return this.registrar.stampAndRegister(registered, input.pdf)
    }
}
