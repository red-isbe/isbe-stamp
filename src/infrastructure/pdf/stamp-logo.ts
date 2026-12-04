import { readFile } from 'node:fs/promises'
import { JpegEmbedder, PngEmbedder, type PDFContext, type PDFRef } from '@cantoo/pdf-lib'

/** A logo bigger than this would only bloat every stamped PDF. */
export const MAX_STAMP_LOGO_BYTES = 512 * 1024

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
const JPEG_SIGNATURE = [0xff, 0xd8, 0xff]

export const STAMP_LOGO_FORMAT = { PNG: 'png', JPEG: 'jpeg' } as const

export type StampLogoFormat = (typeof STAMP_LOGO_FORMAT)[keyof typeof STAMP_LOGO_FORMAT]

/** The client's logo for the stamp, validated once at startup. */
export interface StampLogo {
    format: StampLogoFormat
    bytes: Uint8Array
    width: number
    height: number
}

function startsWith(bytes: Uint8Array, signature: readonly number[]): boolean {
    return signature.every((byte, index) => bytes[index] === byte)
}

function embedder(format: StampLogoFormat, bytes: Uint8Array): Promise<PngEmbedder | JpegEmbedder> {
    return format === STAMP_LOGO_FORMAT.PNG ? PngEmbedder.for(bytes) : JpegEmbedder.for(bytes)
}

export class InvalidStampLogoError extends Error {
    constructor(readonly reason: string) {
        super(reason)
        this.name = 'InvalidStampLogoError'
    }
}

/** Validates and decodes logo bytes; the reason says what is wrong with them. */
export async function decodeStampLogo(bytes: Uint8Array): Promise<StampLogo> {
    if (bytes.length > MAX_STAMP_LOGO_BYTES) throw new InvalidStampLogoError(`is larger than ${MAX_STAMP_LOGO_BYTES} bytes`)
    const format = startsWith(bytes, PNG_SIGNATURE)
        ? STAMP_LOGO_FORMAT.PNG
        : startsWith(bytes, JPEG_SIGNATURE)
          ? STAMP_LOGO_FORMAT.JPEG
          : null
    if (format === null) throw new InvalidStampLogoError('is not a PNG or JPEG image')
    try {
        const { width, height } = await embedder(format, bytes)
        return { format, bytes, width, height }
    } catch {
        throw new InvalidStampLogoError(`is not a valid ${format.toUpperCase()} image`)
    }
}

/**
 * Reads and decodes the logo, so a wrong file stops Stamp at startup with the reason
 * instead of failing on the first stamp.
 */
export async function loadStampLogo(path: string): Promise<StampLogo> {
    const fail = (reason: string) => new Error(`Invalid configuration: STAMP_LOGO_FILE: ${path} ${reason}`)
    let bytes: Uint8Array
    try {
        bytes = new Uint8Array(await readFile(path))
    } catch (error) {
        throw fail(`cannot be read (${(error as NodeJS.ErrnoException).code ?? 'unreadable'})`)
    }
    try {
        return await decodeStampLogo(bytes)
    } catch (error) {
        if (error instanceof InvalidStampLogoError) throw fail(error.reason)
        throw error
    }
}

/** Embeds the logo as an image XObject in the document being stamped. */
export async function embedStampLogo(context: PDFContext, logo: StampLogo): Promise<PDFRef> {
    return (await embedder(logo.format, logo.bytes)).embedIntoContext(context)
}
