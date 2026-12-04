// Writes a one-page PDF with the given text, so every test document has its own hash.
//   node scripts/sample-pdf.mjs ejemplo.pdf "Mi documento de prueba"
import { writeFileSync } from 'node:fs'

const [out, text = `Documento de prueba ${new Date().toISOString()}`] = process.argv.slice(2)
if (out === undefined) {
    console.error('Uso: node scripts/sample-pdf.mjs <salida.pdf> [texto]')
    process.exit(1)
}
const safe = text.replace(/[()\\]/g, ' ')
const stream = `BT /F1 14 Tf 72 720 Td (${safe}) Tj ET`
const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
]
let pdf = '%PDF-1.4\n'
const offsets = objects.map((object, index) => {
    const offset = Buffer.byteLength(pdf)
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`
    return offset
})
const xref = Buffer.byteLength(pdf)
pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
pdf += offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')
pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
writeFileSync(out, pdf)
console.log(out)
