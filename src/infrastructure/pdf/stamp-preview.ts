import { PDFDocument, StandardFonts, rgb } from '@cantoo/pdf-lib'
import type { PdfStamper } from '../../application/ports/pdf.js'
import { STAMP_POLICY } from '../../domain/stamp-policy.js'

/** A4 in points. */
const PAGE = { WIDTH: 595.28, HEIGHT: 841.89 } as const
/** Fictitious values: a preview never shows a real hash or transaction. */
const SAMPLE_HASH = '0'.repeat(64)
const SAMPLE_TRANSACTION = `0x${'0'.repeat(64)}`

const BODY = [
    'Este documento solo sirve para ver cómo quedará el sello con la configuración elegida.',
    'La huella, la transacción y la fecha que muestra el sello son ficticias: no está registrado',
    'en la red ISBE y no tiene ningún valor.',
    '',
    'El sello se coloca en la zona libre de la última página más cercana a la posición elegida,',
    'sin tapar nunca el contenido. Si no hay sitio, se añade una página final.',
]

/**
 * A sample document stamped exactly as a real one would be, with the given stamper: same
 * placement rules, same fixed certifying text, same logo. Nothing is registered or stored.
 */
export async function stampPreviewPdf(stamper: PdfStamper, verificationBaseUrl: string, now: Date = new Date()): Promise<Uint8Array> {
    const document = await PDFDocument.create()
    document.setTitle('Vista previa del sello - Registro de evidencia ISBE')
    const page = document.addPage([PAGE.WIDTH, PAGE.HEIGHT])
    const regular = await document.embedFont(StandardFonts.Helvetica)
    const bold = await document.embedFont(StandardFonts.HelveticaBold)
    // Text in the middle of the page: head and foot stay free, so every position can be seen.
    page.drawText('VISTA PREVIA - DOCUMENTO DE EJEMPLO', { x: 60, y: 560, size: 16, font: bold, color: rgb(0.6, 0.1, 0.1) })
    BODY.forEach((line, index) => page.drawText(line, { x: 60, y: 520 - index * 16, size: 10, font: regular }))
    const pdf = await document.save({ useObjectStreams: false })

    const result = await stamper.stamp(
        pdf,
        {
            verificationUrl: `${verificationBaseUrl.replace(/\/+$/, '')}/${SAMPLE_HASH}`,
            transactionHash: SAMPLE_TRANSACTION,
            registeredAt: now,
        },
        STAMP_POLICY.VISUAL_STAMP
    )
    if (result.pdf === null) throw new Error('The preview document has no room for the stamp')
    return result.pdf
}
