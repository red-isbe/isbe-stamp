import {
    PDFArray,
    PDFDict,
    PDFHexString,
    PDFName,
    PDFNumber,
    PDFPageLeaf,
    PDFRef,
    PDFString,
    type PDFContext,
    type PDFDocument,
} from '@cantoo/pdf-lib'
import {
    STAMP_OUTCOME,
    type PdfStamper,
    type StampContent,
    type StampResult,
} from '../../application/ports/pdf.js'
import {
    UNSUPPORTED_DOCUMENT_REASON,
    UnsupportedDocumentError,
} from '../../domain/errors.js'
import { STAMP_POLICY, type VisualStampPolicy } from '../../domain/stamp-policy.js'
import { rectFromArray, type Rect } from './geometry.js'
import { loadPdf } from './load-pdf.js'
import { pageOccupancy } from './page-occupancy.js'
import {
    STAMP_FONT,
    STAMP_LOGO_RESOURCE,
    buildAppearanceStream,
    stampAlternativeText,
    stampSize,
} from './stamp-appearance.js'
import { embedStampLogo, type StampLogo } from './stamp-logo.js'
import { PLACEMENT, STAMP_POSITION, findFreeSlot, type StampDimensions, type StampPosition } from './stamp-placement.js'

// Annotation flags (ISO 32000-1 §12.5.3): Print (bit 3) + Locked (bit 8).
const ANNOTATION_FLAGS = 4 | 128

interface PageEntry {
    node: PDFPageLeaf
    ref: PDFRef
}

type IncrementalSnapshot = ReturnType<PDFDocument['takeSnapshot']>

/** The client's stamp template: where it goes and its logo. The text is fixed. */
export interface StampTemplate {
    position: StampPosition
    logo: StampLogo | null
}

export const DEFAULT_STAMP_TEMPLATE: StampTemplate = { position: STAMP_POSITION.BOTTOM_LEFT, logo: null }

/**
 * Appends the evidence stamp as a /Stamp annotation in an incremental update.
 *
 * The original bytes are returned untouched as a prefix, so existing signatures keep
 * verifying. Only the /Annots entry (or the indirect /Annots array) of the stamped page
 * is rewritten; page content and resources are never modified. That is why the page
 * helpers of the PDF library are not used: they normalize the page (wrapping
 * /Contents and rewriting /Resources), which DocMDP forbids at every level.
 *
 * Placement never covers content: the stamp goes to the free area of the last page
 * closest to the template's position (by default, the footer). Without free space a final
 * page is appended, except for DocMDP-certified or signature-locked documents, where adding pages is forbidden.
 */
export class IncrementalPdfStamper implements PdfStamper {
    /**
     * A fixed template, or a function read on every stamp so a change in the operator's
     * settings applies to the next document without a restart.
     */
    constructor(private readonly template: StampTemplate | (() => StampTemplate) = DEFAULT_STAMP_TEMPLATE) {}

    async stamp(
        pdf: Uint8Array,
        content: StampContent,
        policy: VisualStampPolicy
    ): Promise<StampResult> {
        const document = await loadPdf(pdf)
        const snapshot = document.takeSnapshot()
        const { context } = document
        const last = lastPage(document)
        const visible = visibleBox(last.node)

        const { position, logo } = typeof this.template === 'function' ? this.template() : this.template
        const size = stampSize(logo !== null)
        const occupied = pageOccupancy(last.node)
        const slot = occupied === null ? null : findFreeSlot(visible, size, occupied, position)
        const annotation = async (pageRef: PDFRef, rect: Rect) =>
            stampAnnotation(context, pageRef, rect, content, size, logo === null ? null : {
                ref: await embedStampLogo(context, logo),
                width: logo.width,
                height: logo.height,
            })

        let outcome: StampResult['outcome']
        if (slot !== null) {
            appendAnnotation(context, snapshot, last, await annotation(last.ref, slot))
            outcome = STAMP_OUTCOME.LAST_PAGE
        } else if (policy === STAMP_POLICY.VISUAL_STAMP) {
            const page = appendPage(document, snapshot, visible)
            const rect = emptyPageSlot(visible, size, position)
            page.node.set(PDFName.of('Annots'), context.obj([await annotation(page.ref, rect)]))
            outcome = STAMP_OUTCOME.APPENDED_PAGE
        } else {
            return { outcome: STAMP_OUTCOME.NO_FREE_SPACE, pdf: null }
        }

        const increment = await document.saveIncremental(snapshot)
        const stamped = new Uint8Array(pdf.length + increment.length)
        stamped.set(pdf)
        stamped.set(increment, pdf.length)
        return { outcome, pdf: stamped }
    }
}

interface EmbeddedLogo {
    ref: PDFRef
    width: number
    height: number
}

function stampAnnotation(
    context: PDFContext,
    pageRef: PDFRef,
    rect: Rect,
    content: StampContent,
    size: StampDimensions,
    logo: EmbeddedLogo | null
): PDFRef {
    // Everything the stamp draws lives in its own appearance: page resources stay untouched.
    const appearance = context.register(
        context.stream(buildAppearanceStream(content, logo), {
            Type: 'XObject',
            Subtype: 'Form',
            BBox: [0, 0, size.width, size.height],
            Resources: {
                Font: {
                    [STAMP_FONT.REGULAR]: standardFont('Helvetica'),
                    [STAMP_FONT.BOLD]: standardFont('Helvetica-Bold'),
                },
                ...(logo === null ? {} : { XObject: { [STAMP_LOGO_RESOURCE]: logo.ref } }),
            },
        })
    )
    return context.register(
        context.obj({
            Type: 'Annot',
            Subtype: 'Stamp',
            Rect: [rect.x1, rect.y1, rect.x2, rect.y2],
            F: ANNOTATION_FLAGS,
            P: pageRef,
            NM: PDFString.of(`isbe-evidence-${content.transactionHash}`),
            M: PDFString.of(pdfDate(content.registeredAt)),
            Contents: PDFHexString.fromText(stampAlternativeText(content)),
            AP: { N: appearance },
        })
    )
}

function standardFont(baseFont: string) {
    return {
        Type: 'Font',
        Subtype: 'Type1',
        BaseFont: baseFont,
        Encoding: 'WinAnsiEncoding',
    }
}

function lastPage(document: PDFDocument): PageEntry {
    const pages: PageEntry[] = []
    document.catalog.Pages().traverse((node, ref) => {
        if (node instanceof PDFPageLeaf) pages.push({ node, ref })
    })
    const last = pages.at(-1)
    if (last === undefined) {
        throw new UnsupportedDocumentError(UNSUPPORTED_DOCUMENT_REASON.NO_PAGES)
    }
    return last
}

/** Visible area of the page: CropBox, falling back to MediaBox. */
function visibleBox(page: PDFPageLeaf): Rect {
    const box = page.CropBox() ?? page.MediaBox()
    const values: number[] = []
    for (let index = 0; index < box.size(); index++) {
        values.push(box.lookup(index, PDFNumber).asNumber())
    }
    const rect = rectFromArray(values)
    if (rect === null) {
        throw new UnsupportedDocumentError(UNSUPPORTED_DOCUMENT_REASON.UNREADABLE)
    }
    return rect
}

/** Slot on an appended empty page: the template's position, or the corner if it does not fit. */
function emptyPageSlot(visible: Rect, size: StampDimensions, position: StampPosition): Rect {
    const preferred = findFreeSlot(visible, size, [], position)
    if (preferred !== null) return preferred
    const x = visible.x1 + PLACEMENT.MARGIN
    const y = visible.y1 + PLACEMENT.MARGIN
    return { x1: x, y1: y, x2: x + size.width, y2: y + size.height }
}

function appendAnnotation(
    context: PDFContext,
    snapshot: IncrementalSnapshot,
    page: PageEntry,
    annotation: PDFRef
): void {
    const annots = page.node.get(PDFName.of('Annots'))
    if (annots instanceof PDFRef) {
        const array = context.lookup(annots)
        if (array instanceof PDFArray) {
            // The page keeps pointing to the same array object: only that object changes.
            array.push(annotation)
            snapshot.markRefForSave(annots)
            return
        }
    }
    if (annots instanceof PDFArray) {
        annots.push(annotation)
    } else {
        page.node.set(PDFName.of('Annots'), context.obj([annotation]))
    }
    snapshot.markRefForSave(page.ref)
}

/**
 * Appends an empty page with the size of the last page as a direct kid of the page tree
 * root. Only the root (and its /Kids array when indirect) is rewritten.
 */
function appendPage(
    document: PDFDocument,
    snapshot: IncrementalSnapshot,
    size: Rect
): PageEntry {
    const { context } = document
    const rootRef = document.catalog.get(PDFName.of('Pages'))
    const root = context.lookup(rootRef)
    if (!(rootRef instanceof PDFRef) || !(root instanceof PDFDict)) {
        throw new UnsupportedDocumentError(UNSUPPORTED_DOCUMENT_REASON.UNREADABLE)
    }

    const node = PDFPageLeaf.fromMapWithContext(new Map(), context)
    node.set(PDFName.of('Type'), PDFName.of('Page'))
    node.set(PDFName.of('Parent'), rootRef)
    node.set(PDFName.of('MediaBox'), context.obj([size.x1, size.y1, size.x2, size.y2]))
    // Explicit values so nothing is inherited from the page tree root.
    node.set(PDFName.of('Resources'), context.obj({}))
    node.set(PDFName.of('Rotate'), context.obj(0))
    const ref = context.register(node)

    const kidsEntry = root.get(PDFName.of('Kids'))
    const kids = context.lookup(kidsEntry, PDFArray)
    kids.push(ref)
    if (kidsEntry instanceof PDFRef) snapshot.markRefForSave(kidsEntry)
    const count = context.lookupMaybe(root.get(PDFName.of('Count')), PDFNumber)?.asNumber() ?? 0
    root.set(PDFName.of('Count'), context.obj(count + 1))
    snapshot.markRefForSave(rootRef)

    return { node, ref }
}

function pdfDate(date: Date): string {
    const digits = date.toISOString().replace(/[-:T]/g, '').slice(0, 14)
    return `D:${digits}Z`
}
