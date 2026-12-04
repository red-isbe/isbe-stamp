import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32, deflateSync } from 'node:zlib'
import {
    PDFDocument,
    PDFHeader,
    PDFName,
    PDFString,
    rgb,
    type PDFContext,
    type PDFRef,
} from '@cantoo/pdf-lib'

/** 1.4 forces a classic xref table; 1.7 lets the writer use object and xref streams. */
export const PDF_VERSION = { V1_4: '1.4', V1_7: '1.7' } as const
export type PdfVersion = (typeof PDF_VERSION)[keyof typeof PDF_VERSION]

export const APPROVAL_SIGNATURE = { NONE: 'none', FLAT: 'flat', INHERITED: 'inherited' } as const
export type ApprovalSignature = (typeof APPROVAL_SIGNATURE)[keyof typeof APPROVAL_SIGNATURE]

export const EXISTING_ANNOTS = { NONE: 'none', INLINE: 'inline', INDIRECT: 'indirect' } as const
export type ExistingAnnots = (typeof EXISTING_ANNOTS)[keyof typeof EXISTING_ANNOTS]

/** DocMDP certification: permission level, or DOCMDP_WITHOUT_P to omit /P (defaults to 2). */
export const DOCMDP_WITHOUT_P = 'without-p' as const

/** Where a signature lock is written: the field's /Lock, or a FieldMDP reference in /V. */
export const LOCK_IN = { FIELD: 'field', REFERENCE: 'reference' } as const
export type LockIn = (typeof LOCK_IN)[keyof typeof LOCK_IN]

/** Document lock set by the approval signature (ISO 32000-2 §12.7.5.5). */
export interface SignatureLock {
    /** Permission level; omitted, the lock covers form fields only. */
    p?: number
    in: LockIn
    /** Leaves the field unsigned (no /V): a lock only applies once its field is signed. */
    unsigned?: boolean
}

export interface PdfFixtureOptions {
    version?: PdfVersion
    docMdp?: number | typeof DOCMDP_WITHOUT_P
    approvalSignature?: ApprovalSignature
    /** Locks the document from the approval signature (FLAT unless approvalSignature says otherwise). */
    signatureLock?: SignatureLock
    /** Existing annotation in the footer of the last page, at [40 40 60 60]. */
    existingAnnots?: ExistingAnnots
    /** Footer text «Contenido original del documento» at 50,60 (12pt). */
    withContent?: boolean
    /** Paints the whole last page, leaving no free space. */
    fillPage?: boolean
    /** Draws an embedded page (form XObject) at [30 30 230 130]. */
    embeddedForm?: boolean
}

/**
 * Synthetic PDFs with the structures Stamp inspects. Signatures are structural only
 * (no CMS blob): enough to exercise detection and byte preservation.
 */
export async function buildPdf(options: PdfFixtureOptions = {}): Promise<Uint8Array> {
    const version = options.version ?? PDF_VERSION.V1_7
    const doc = await PDFDocument.create({ updateMetadata: false })
    if (version === PDF_VERSION.V1_4) doc.context.header = PDFHeader.forVersion(1, 4)
    const { context, catalog } = doc

    doc.addPage([595, 842])
    const last = doc.addPage([595, 842])
    if (options.withContent === true) {
        last.drawText('Contenido original del documento', { x: 50, y: 60, size: 12 })
    }
    if (options.fillPage === true) {
        last.drawRectangle({ x: 0, y: 0, width: 595, height: 842, color: rgb(0.85, 0.85, 0.85) })
    }
    if (options.embeddedForm === true) {
        const source = await PDFDocument.create()
        source.addPage([200, 100]).drawRectangle({ x: 0, y: 0, width: 200, height: 100, color: rgb(0.2, 0.4, 0.8) })
        const [embedded] = await doc.embedPdf(await source.save())
        if (embedded === undefined) throw new Error('Embedding failed')
        last.drawPage(embedded, { x: 30, y: 30, width: 200, height: 100 })
    }

    if (options.docMdp !== undefined) {
        const params =
            options.docMdp === DOCMDP_WITHOUT_P
                ? { Type: 'TransformParams', V: '1.2' }
                : { Type: 'TransformParams', V: '1.2', P: options.docMdp }
        const signature = context.register(
            context.obj({
                Type: 'Sig',
                Filter: 'Adobe.PPKLite',
                SubFilter: 'adbe.pkcs7.detached',
                Reference: [
                    { Type: 'SigRef', TransformMethod: 'DocMDP', TransformParams: params },
                ],
            })
        )
        catalog.set(PDFName.of('Perms'), context.obj({ DocMDP: signature }))
    }

    const lock = options.signatureLock
    const approval = options.approvalSignature ?? (lock === undefined ? APPROVAL_SIGNATURE.NONE : APPROVAL_SIGNATURE.FLAT)
    if (approval !== APPROVAL_SIGNATURE.NONE) {
        catalog.set(
            PDFName.of('AcroForm'),
            context.obj({ Fields: [signatureField(context, approval, lock)], SigFlags: 3 })
        )
    }

    const annots = options.existingAnnots ?? EXISTING_ANNOTS.NONE
    if (annots !== EXISTING_ANNOTS.NONE) {
        const note = context.register(
            context.obj({
                Type: 'Annot',
                Subtype: 'Text',
                Rect: [40, 40, 60, 60],
                Contents: PDFString.of('Nota previa'),
            })
        )
        const array = context.obj([note])
        last.node.set(
            PDFName.of('Annots'),
            annots === EXISTING_ANNOTS.INDIRECT ? context.register(array) : array
        )
    }

    return doc.save({ useObjectStreams: version === PDF_VERSION.V1_7 })
}

function signatureField(context: PDFContext, approval: ApprovalSignature, lock?: SignatureLock): PDFRef {
    const lockParams = lock?.p === undefined ? {} : { P: lock.p }
    const reference =
        lock?.in === LOCK_IN.REFERENCE
            ? { Reference: [{ Type: 'SigRef', TransformMethod: 'FieldMDP', TransformParams: { Type: 'TransformParams', Action: 'All', V: '1.2', ...lockParams } }] }
            : {}
    const fieldLock =
        lock?.in === LOCK_IN.FIELD ? { Lock: context.obj({ Type: 'SigFieldLock', Action: 'All', ...lockParams }) } : {}
    const value =
        lock?.unsigned === true
            ? {}
            : { V: context.register(context.obj({ Type: 'Sig', Filter: 'Adobe.PPKLite', ...reference })) }
    if (approval === APPROVAL_SIGNATURE.FLAT) {
        return context.register(
            context.obj({
                FT: 'Sig',
                T: PDFString.of('Firma1'),
                ...value,
                ...fieldLock,
                Type: 'Annot',
                Subtype: 'Widget',
                Rect: [0, 0, 0, 0],
            })
        )
    }
    // /FT and /Lock on the parent only: the signed kid inherits them.
    const kid = context.register(
        context.obj({ ...value, Type: 'Annot', Subtype: 'Widget', Rect: [0, 0, 0, 0] })
    )
    return context.register(context.obj({ FT: 'Sig', T: PDFString.of('Firmas'), ...fieldLock, Kids: [kid] }))
}

export function latin1(bytes: Uint8Array): string {
    return Buffer.from(bytes).toString('latin1')
}

function hasPdfinfo(): boolean {
    return spawnSync('pdfinfo', ['-v']).error === undefined
}

/** Poppler is an independent parser: it reports broken xref offsets our own library tolerates. */
export const PDFINFO_AVAILABLE = hasPdfinfo()

export interface PdfinfoResult {
    pages: number
    stderr: string
}

export function runPdfinfo(pdf: Uint8Array): PdfinfoResult {
    const dir = mkdtempSync(join(tmpdir(), 'isbe-stamp-'))
    const file = join(dir, 'document.pdf')
    try {
        writeFileSync(file, pdf)
        // Poppler reports xref problems on stderr even when it exits 0.
        const result = spawnSync('pdfinfo', [file], { encoding: 'utf8' })
        const pages = Number(/^Pages:\s+(\d+)/m.exec(result.stdout)?.[1] ?? 0)
        return { pages, stderr: result.stderr }
    } finally {
        rmSync(dir, { recursive: true, force: true })
    }
}

/** Renders one page in 8-bit grayscale with poppler; returns the raw pixels. */
export function renderGray(pdf: Uint8Array, page: number, dpi = 36): Uint8Array {
    const dir = mkdtempSync(join(tmpdir(), 'isbe-stamp-'))
    try {
        const file = join(dir, 'document.pdf')
        writeFileSync(file, pdf)
        const output = join(dir, 'page')
        const args = ['-gray', '-r', String(dpi), '-f', String(page), '-l', String(page), '-singlefile', file, output]
        const result = spawnSync('pdftoppm', args)
        if (result.status !== 0) throw new Error(`pdftoppm failed: ${String(result.stderr)}`)
        const pgm = readFileSync(`${output}.pgm`)
        // Binary PGM: "P5\n<width> <height>\n<maxval>\n" followed by one byte per pixel.
        const header = /^P5\s+(\d+)\s+(\d+)\s+(\d+)\s/.exec(pgm.subarray(0, 64).toString('latin1'))
        if (header === null) throw new Error('Unexpected PGM header')
        return new Uint8Array(pgm.subarray(header[0].length))
    } finally {
        rmSync(dir, { recursive: true, force: true })
    }
}

/** A real RGB PNG of the given size (solid colour), built with zlib: enough to embed. */
export function buildPng(width: number, height: number): Uint8Array {
    const chunk = (type: string, data: Buffer) => {
        const length = Buffer.alloc(4)
        length.writeUInt32BE(data.length)
        const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
        const crc = Buffer.alloc(4)
        crc.writeUInt32BE(crc32(body))
        return Buffer.concat([length, body, crc])
    }
    const header = Buffer.alloc(13)
    header.writeUInt32BE(width, 0)
    header.writeUInt32BE(height, 4)
    header.set([8, 2, 0, 0, 0], 8) // 8-bit RGB, no interlace
    // Each row: filter byte 0 followed by the pixels.
    const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, 0x30)])
    const pixels = Buffer.concat(Array.from({ length: height }, () => row))
    return new Uint8Array(
        Buffer.concat([
            Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
            chunk('IHDR', header),
            chunk('IDAT', deflateSync(pixels)),
            chunk('IEND', Buffer.alloc(0)),
        ])
    )
}
