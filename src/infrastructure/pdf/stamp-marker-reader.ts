import { createHash } from 'node:crypto'
import { PDFArray, PDFDict, PDFHexString, PDFName, PDFPageLeaf, PDFString } from '@cantoo/pdf-lib'
import type { StampMarker, StampMarkerReader, StampMarkers } from '../../application/ports/pdf.js'
import { UNSUPPORTED_DOCUMENT_REASON, UnsupportedDocumentError } from '../../domain/errors.js'
import { isSha256Hex, toSha256Hex, type Sha256Hex } from '../../domain/hash.js'
import { loadPdf } from './load-pdf.js'

/** /NM of every stamp this instance writes: `isbe-evidence-<transaction hash>`. */
export const STAMP_NAME_PREFIX = 'isbe-evidence-'

const TRANSACTION_PATTERN = /^0x[0-9a-fA-F]{64}$/
const HASH_IN_URL = /(0x[0-9a-fA-F]{64})(?![0-9a-fA-F])/g
const URL_PATTERN = /https?:\/\/\S+/g
const EOF_MARKER = Buffer.from('%%EOF')

/**
 * Finds ISBE evidence stamps in a PDF: /Stamp annotations named like the ones Stamp
 * writes. What they claim (transaction, original hash) is returned as is, unverified.
 */
export class PdfStampMarkerReader implements StampMarkerReader {
    async read(pdf: Uint8Array): Promise<StampMarkers> {
        const document = await loadPdf(pdf)
        const markers: StampMarker[] = []
        let page = 0
        let pages
        try {
            pages = document.catalog.Pages()
        } catch {
            // The parser is lenient: a file with a header and no page tree only fails here.
            throw new UnsupportedDocumentError(UNSUPPORTED_DOCUMENT_REASON.UNREADABLE)
        }
        pages.traverse((node) => {
            if (!(node instanceof PDFPageLeaf)) return
            page += 1
            const annots = node.lookupMaybe(PDFName.of('Annots'), PDFArray)
            for (let index = 0; index < (annots?.size() ?? 0); index++) {
                const annotation = annots?.lookupMaybe(index, PDFDict)
                if (annotation?.lookupMaybe(PDFName.of('Subtype'), PDFName) !== PDFName.of('Stamp')) continue
                const name = text(annotation.lookup(PDFName.of('NM')))
                if (name === null || !name.startsWith(STAMP_NAME_PREFIX)) continue
                markers.push(markerOf(page, name.slice(STAMP_NAME_PREFIX.length), text(annotation.lookup(PDFName.of('Contents')))))
            }
        })
        return { markers, earlierRevisions: earlierRevisions(pdf) }
    }
}

function markerOf(page: number, transaction: string, contents: string | null): StampMarker {
    const verificationUrl = contents?.match(URL_PATTERN)?.at(-1) ?? null
    const candidate = verificationUrl === null ? undefined : [...verificationUrl.matchAll(HASH_IN_URL)].at(-1)?.[1]?.toLowerCase()
    return {
        page,
        transactionHash: TRANSACTION_PATTERN.test(transaction) ? transaction.toLowerCase() : null,
        verificationUrl,
        referencedHash: isSha256Hex(candidate) ? candidate : null,
    }
}

function text(value: unknown): string | null {
    if (value instanceof PDFString || value instanceof PDFHexString) return value.decodeText()
    return null
}

/**
 * Hash of every revision before the last one. A revision ends at %%EOF plus its end-of-line;
 * the stamper appends after the original's exact bytes, so both endings are tried.
 */
export function earlierRevisions(pdf: Uint8Array): Sha256Hex[] {
    const bytes = Buffer.from(pdf.buffer, pdf.byteOffset, pdf.byteLength)
    const markers: number[] = []
    for (let at = bytes.indexOf(EOF_MARKER); at !== -1; at = bytes.indexOf(EOF_MARKER, at + 1)) markers.push(at)
    const ends = new Set<number>()
    // The last %%EOF closes the current revision, whatever trails it.
    for (const at of markers.slice(0, -1)) {
        let end = at + EOF_MARKER.length
        ends.add(end)
        if (bytes[end] === 0x0d) end += 1
        if (bytes[end] === 0x0a) end += 1
        ends.add(end)
    }
    const hashes: Sha256Hex[] = []
    for (const end of [...ends].sort((a, b) => a - b)) {
        hashes.push(toSha256Hex(`0x${createHash('sha256').update(bytes.subarray(0, end)).digest('hex')}`))
    }
    return hashes
}
