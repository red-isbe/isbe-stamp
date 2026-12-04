import QRCode from 'qrcode'
import type { StampContent } from '../../application/ports/pdf.js'

/** Stamp without logo: QR and the fixed certifying text. */
export const STAMP_SIZE = { WIDTH: 300, HEIGHT: 84 } as const

const PADDING = 6
const QR_SIZE = STAMP_SIZE.HEIGHT - 2 * PADDING
/** Square slot for the client's logo, appended to the right of the text. */
const LOGO_SLOT = STAMP_SIZE.HEIGHT - 2 * PADDING

/** Name of the logo image in the appearance resources. */
export const STAMP_LOGO_RESOURCE = 'Logo'

export interface LogoPlacement {
    /** Intrinsic size of the image, to keep its aspect ratio. */
    width: number
    height: number
}

export function stampSize(withLogo: boolean): { width: number; height: number } {
    return {
        width: STAMP_SIZE.WIDTH + (withLogo ? LOGO_SLOT + PADDING : 0),
        height: STAMP_SIZE.HEIGHT,
    }
}
const QR_QUIET_ZONE_MODULES = 2
const TEXT_X = PADDING + QR_SIZE + PADDING

export const STAMP_FONT = { REGULAR: 'F1', BOLD: 'F2' } as const

type StampFont = (typeof STAMP_FONT)[keyof typeof STAMP_FONT]

interface StampLine {
    text: string
    font: StampFont
    size: number
}

/** Formats the block time unambiguously: always UTC, never the local timezone. */
export function formatUtc(date: Date): string {
    return `${date.toISOString().slice(0, 19).replace('T', ' ')} UTC`
}

/**
 * Stamp wording. It certifies existence and integrity only, never that ISBE endorses the
 * content, and uses the mandatory terminology («registro de evidencia», never «sello de tiempo»).
 */
/**
 * What the evidence certifies, identical in every stamp: no setting changes it. The
 * operator's settings only choose the position and the logo.
 */
export const STAMP_CERTIFYING_TEXT = [
    'Registro de evidencia - Red ISBE',
    'Este documento existía con este contenido exacto en la fecha',
    'indicada. No acredita la veracidad ni la validez de su contenido.',
] as const

export function stampLines(content: StampContent): StampLine[] {
    const [title, existed, notEndorsed] = STAMP_CERTIFYING_TEXT
    return [
        { text: title, font: STAMP_FONT.BOLD, size: 8 },
        { text: existed, font: STAMP_FONT.REGULAR, size: 6 },
        { text: notEndorsed, font: STAMP_FONT.REGULAR, size: 6 },
        {
            text: `Fecha del bloque: ${formatUtc(content.registeredAt)}`,
            font: STAMP_FONT.REGULAR,
            size: 6,
        },
        { text: 'Transacción:', font: STAMP_FONT.REGULAR, size: 6 },
        { text: content.transactionHash, font: STAMP_FONT.REGULAR, size: 4.5 },
        { text: 'Verifique escaneando el código QR.', font: STAMP_FONT.REGULAR, size: 6 },
    ]
}

/** Full text for the annotation /Contents (accessibility and copy/paste). */
export function stampAlternativeText(content: StampContent): string {
    return [
        ...stampLines(content).map((line) => line.text),
        content.verificationUrl,
    ].join('\n')
}

/** Encodes text as a PDF literal string in WinAnsiEncoding (Latin-1 range). */
export function toPdfLiteral(text: string): string {
    let literal = '('
    for (const char of text) {
        const code = char.codePointAt(0) ?? 0
        if (code > 0xff) {
            throw new Error(`Character not encodable in WinAnsi: ${char}`)
        }
        if (char === '(' || char === ')' || char === '\\') {
            literal += `\\${char}`
        } else if (code < 0x20 || code > 0x7e) {
            literal += `\\${code.toString(8).padStart(3, '0')}`
        } else {
            literal += char
        }
    }
    return `${literal})`
}

function n(value: number): string {
    return Number(value.toFixed(3)).toString()
}

export interface ModuleRun {
    row: number
    column: number
    length: number
}

export interface QrModules {
    size: number
    runs: ModuleRun[]
}

/** Dark QR modules merged into horizontal runs, so each run is a single rectangle. */
export function qrRuns(url: string): QrModules {
    const { modules } = QRCode.create(url, { errorCorrectionLevel: 'M' })
    const runs: ModuleRun[] = []
    for (let row = 0; row < modules.size; row++) {
        let start = -1
        for (let column = 0; column <= modules.size; column++) {
            const dark = column < modules.size && modules.get(row, column) === 1
            if (dark && start < 0) start = column
            if (!dark && start >= 0) {
                runs.push({ row, column: start, length: column - start })
                start = -1
            }
        }
    }
    return { size: modules.size, runs }
}

/** Logo scaled to fit its slot, keeping its aspect ratio and centred in it. */
function logoOps(logo: LogoPlacement): string[] {
    const scale = Math.min(LOGO_SLOT / logo.width, LOGO_SLOT / logo.height)
    const width = logo.width * scale
    const height = logo.height * scale
    const x = STAMP_SIZE.WIDTH + (LOGO_SLOT - width) / 2
    const y = PADDING + (LOGO_SLOT - height) / 2
    return ['q', `${n(width)} 0 0 ${n(height)} ${n(x)} ${n(y)} cm`, `/${STAMP_LOGO_RESOURCE} Do`, 'Q']
}

/**
 * Content stream of the stamp appearance (form XObject), in its own BBox coordinates.
 * The certifying text is fixed; only the logo and the position are the client's.
 */
export function buildAppearanceStream(content: StampContent, logo: LogoPlacement | null = null): string {
    const { width, height } = stampSize(logo !== null)
    const ops: string[] = [
        'q',
        '1 1 1 rg',
        `0 0 ${width} ${height} re f`,
        '0.35 0.35 0.35 RG 0.6 w',
        `0.3 0.3 ${n(width - 0.6)} ${n(height - 0.6)} re S`,
    ]

    const { size, runs } = qrRuns(content.verificationUrl)
    const module = QR_SIZE / (size + 2 * QR_QUIET_ZONE_MODULES)
    ops.push('0 0 0 rg')
    for (const run of runs) {
        const x = PADDING + (run.column + QR_QUIET_ZONE_MODULES) * module
        const y = PADDING + QR_SIZE - (run.row + 1 + QR_QUIET_ZONE_MODULES) * module
        ops.push(`${n(x)} ${n(y)} ${n(run.length * module)} ${n(module)} re`)
    }
    ops.push('f')

    ops.push('BT', '0 0 0 rg')
    let y = STAMP_SIZE.HEIGHT - PADDING
    for (const line of stampLines(content)) {
        y -= line.size + 2.5
        ops.push(
            `/${line.font} ${n(line.size)} Tf`,
            `1 0 0 1 ${TEXT_X} ${n(y)} Tm`,
            `${toPdfLiteral(line.text)} Tj`
        )
    }
    ops.push('ET')
    if (logo !== null) ops.push(...logoOps(logo))
    ops.push('Q')
    return ops.join('\n')
}
