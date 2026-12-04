import { EncryptedPDFError, PDFDocument } from '@cantoo/pdf-lib'
import {
    UNSUPPORTED_DOCUMENT_REASON,
    UnsupportedDocumentError,
} from '../../domain/errors.js'

/** Parses a PDF without touching its metadata; maps parser failures to domain errors. */
export async function loadPdf(pdf: Uint8Array): Promise<PDFDocument> {
    try {
        return await PDFDocument.load(pdf, { updateMetadata: false })
    } catch (error) {
        if (error instanceof EncryptedPDFError) {
            throw new UnsupportedDocumentError(UNSUPPORTED_DOCUMENT_REASON.ENCRYPTED)
        }
        throw new UnsupportedDocumentError(UNSUPPORTED_DOCUMENT_REASON.UNREADABLE)
    }
}
