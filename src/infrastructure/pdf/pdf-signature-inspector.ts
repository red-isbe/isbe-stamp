import {
    PDFArray,
    PDFDict,
    PDFName,
    PDFNumber,
    type PDFDocument,
} from '@cantoo/pdf-lib'
import type { PdfInspection, PdfInspector } from '../../application/ports/pdf.js'
import {
    PDF_SIGNATURE_STATE,
    type PdfSignatureState,
} from '../../domain/stamp-policy.js'
import { loadPdf } from './load-pdf.js'

// ISO 32000-1 §12.8.2.2: when TransformParams omits /P the permission level is 2.
const DEFAULT_DOCMDP_PERMISSION = 2
// Unknown permission values count as the most restrictive level: never modify.
const MOST_RESTRICTIVE_PERMISSION = 1

const DOCMDP_STATE_BY_PERMISSION: Record<number, PdfSignatureState> = {
    1: PDF_SIGNATURE_STATE.DOCMDP_NO_CHANGES,
    2: PDF_SIGNATURE_STATE.DOCMDP_FORM_FILLING,
    3: PDF_SIGNATURE_STATE.DOCMDP_ANNOTATIONS,
}

const LOCK_STATE_BY_PERMISSION: Record<number, PdfSignatureState> = {
    1: PDF_SIGNATURE_STATE.LOCKED_NO_CHANGES,
    2: PDF_SIGNATURE_STATE.LOCKED_FORM_FILLING,
    3: PDF_SIGNATURE_STATE.LOCKED_ANNOTATIONS,
}

/**
 * Detects prior signatures and the most restrictive permission they impose: a DocMDP
 * certification, or the lock an approval signature sets on the document when signed
 * (ISO 32000-2 §12.7.5.5: /P in the field's /Lock, also written as a FieldMDP reference
 * in the signature). Acrobat writes the latter for «lock document after signing».
 */
export class PdfSignatureInspector implements PdfInspector {
    async inspect(pdf: Uint8Array): Promise<PdfInspection> {
        const document = await loadPdf(pdf)
        const certification = docMdpPermission(document)
        const fields = signedFields(document)
        const lock = fields.lockPermission
        // On a tie the certification names the state: it is what validators show first.
        if (certification !== null && (lock === null || certification <= lock)) {
            return { signatureState: stateFor(DOCMDP_STATE_BY_PERMISSION, certification) }
        }
        if (lock !== null) {
            return { signatureState: stateFor(LOCK_STATE_BY_PERMISSION, lock) }
        }
        return {
            signatureState: fields.signed
                ? PDF_SIGNATURE_STATE.SIGNED_WITHOUT_DOCMDP
                : PDF_SIGNATURE_STATE.UNSIGNED,
        }
    }
}

function stateFor(states: Record<number, PdfSignatureState>, permission: number): PdfSignatureState {
    return states[permission]!
}

/** Read before comparing, so an unknown value can never look more permissive than a known one. */
function permissionValue(value: PDFNumber | undefined): number | null {
    if (value === undefined) return null
    const permission = value.asNumber()
    return permission === 1 || permission === 2 || permission === 3 ? permission : MOST_RESTRICTIVE_PERMISSION
}

function docMdpPermission(document: PDFDocument): number | null {
    const signature = document.catalog
        .lookupMaybe(PDFName.of('Perms'), PDFDict)
        ?.lookupMaybe(PDFName.of('DocMDP'), PDFDict)
    if (signature === undefined) return null
    return transformPermission(signature, 'DocMDP') ?? DEFAULT_DOCMDP_PERMISSION
}

/** /P of the first signature reference using the given transform method; null without one. */
function transformPermission(signature: PDFDict, method: string): number | null {
    const references = signature.lookupMaybe(PDFName.of('Reference'), PDFArray)
    for (let index = 0; index < (references?.size() ?? 0); index++) {
        const reference = references?.lookupMaybe(index, PDFDict)
        if (reference?.lookupMaybe(PDFName.of('TransformMethod'), PDFName) !== PDFName.of(method)) {
            continue
        }
        const params = reference.lookupMaybe(PDFName.of('TransformParams'), PDFDict)
        const permission = permissionValue(params?.lookupMaybe(PDFName.of('P'), PDFNumber))
        // A DocMDP reference without /P still certifies (P=2); a FieldMDP one without /P
        // locks form fields only, which never stops an annotation.
        if (permission !== null) return permission
        return method === 'DocMDP' ? DEFAULT_DOCMDP_PERMISSION : null
    }
    return null
}

/** Lowest (most restrictive) of two permissions, ignoring absent ones. */
function strictest(a: number | null, b: number | null): number | null {
    if (a === null) return b
    if (b === null) return a
    return Math.min(a, b)
}

interface SignedFields {
    signed: boolean
    /** Most restrictive document permission set by a signed field's lock; null if none. */
    lockPermission: number | null
}

// Bounds the walk so a crafted PDF with cyclic /Kids cannot hang Stamp.
const MAX_FIELD_DEPTH = 32

function signedFields(document: PDFDocument): SignedFields {
    const fields = document.catalog
        .lookupMaybe(PDFName.of('AcroForm'), PDFDict)
        ?.lookupMaybe(PDFName.of('Fields'), PDFArray)
    const found: SignedFields = { signed: false, lockPermission: null }
    if (fields !== undefined) walkFields(fields, undefined, undefined, 0, found)
    return found
}

/**
 * Walks the field tree. /FT is inheritable and /Lock is read up to the nearest ancestor,
 * so a widget kid signed under a locked parent field counts. A lock only applies once its
 * field is signed (it has a /V signature dictionary).
 */
function walkFields(
    fields: PDFArray,
    inheritedType: PDFName | undefined,
    inheritedLock: PDFDict | undefined,
    depth: number,
    found: SignedFields
): void {
    if (depth > MAX_FIELD_DEPTH) return
    for (let index = 0; index < fields.size(); index++) {
        const field = fields.lookupMaybe(index, PDFDict)
        if (field === undefined) continue
        const type = field.lookupMaybe(PDFName.of('FT'), PDFName) ?? inheritedType
        const lock = field.lookupMaybe(PDFName.of('Lock'), PDFDict) ?? inheritedLock
        const signature = field.lookupMaybe(PDFName.of('V'), PDFDict)
        if (type === PDFName.of('Sig') && signature !== undefined) {
            found.signed = true
            const lockP = permissionValue(lock?.lookupMaybe(PDFName.of('P'), PDFNumber))
            found.lockPermission = strictest(
                found.lockPermission,
                strictest(lockP, transformPermission(signature, 'FieldMDP'))
            )
        }
        const kids = field.lookupMaybe(PDFName.of('Kids'), PDFArray)
        if (kids !== undefined) walkFields(kids, type, lock, depth + 1, found)
    }
}
