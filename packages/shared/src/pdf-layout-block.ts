import { z } from 'zod'

/**
 * Digital-PDF text block geometry from pdf.js text items.
 *
 * Coordinates are **PDF points** at viewport scale=1 (same space as
 * `page.getViewport({ scale: 1 })`). Origin is PDF user space: bottom-left,
 * y increases upward. Convert to CSS top-left with:
 *   top = pageHeight - y - (height ?? 0)
 *
 * Scan / OCR path (Phase B): same shape from ODL Hybrid JSON
 * `bounding box` → {@link OcrLayoutBlock}. Do not invent geometry from band OCR.
 *
 * Mirror IR (P1): optional fontSize / fontWeight / align / indentLevel so the
 * dual-pane right pane can follow the left PDF hierarchy.
 */
export const PdfLayoutBlockSchema = z.object({
  text: z.string(),
  /** Left edge in PDF points. */
  x: z.number(),
  /** Baseline y in PDF points (bottom-left origin). */
  y: z.number(),
  width: z.number().nonnegative().optional(),
  height: z.number().nonnegative().optional(),
  pageWidth: z.number().positive(),
  pageHeight: z.number().positive(),
  /** Dominant glyph size in PDF points (from pdf.js transform / height). */
  fontSize: z.number().positive().optional(),
  /** 400 regular · 600 semibold · 700 bold (from font name heuristics). */
  fontWeight: z.number().int().min(100).max(900).optional(),
  /** Horizontal alignment inferred from box vs page. */
  align: z.enum(['left', 'center', 'right']).optional(),
  /**
   * Nesting vs page body left margin (0 = body column, 1+ = indented list/clause).
   * Filled by {@link enrichPdfLayoutIndentLevels}.
   */
  indentLevel: z.number().int().min(0).max(3).optional(),
})

export type PdfLayoutBlock = z.infer<typeof PdfLayoutBlockSchema>

/**
 * Alias for scan-path geometry from ODL Hybrid JSON bounding boxes.
 * Same PDF-point contract as {@link PdfLayoutBlock}; producer differs
 * (ODL boxes → blocks), not the dual-pane consumer.
 */
export type OcrLayoutBlock = PdfLayoutBlock
export const OcrLayoutBlockSchema = PdfLayoutBlockSchema

/** Infer CSS font-weight from a pdf.js / PDF font resource name. */
export function inferFontWeightFromName(fontName: string | null | undefined): number {
  const name = (fontName ?? '').toLowerCase()
  if (!name) return 400
  if (/black|heavy|extrabold|ultra/.test(name)) return 800
  if (/bold|demi|semibold|semi_bold|demi_bold/.test(name)) return 700
  if (/medium/.test(name)) return 500
  if (/light|thin|extralight/.test(name)) return 300
  return 400
}

/**
 * True when the block's horizontal center is near the page midline.
 * Used so titles/headers center only when the PDF placed them that way.
 * Wide body columns whose box spans mid-page stay left-aligned.
 */
export function isCenteredBlock(
  block: Pick<PdfLayoutBlock, 'x' | 'width' | 'pageWidth'>,
  toleranceRatio = 0.08,
): boolean {
  if (!(block.pageWidth > 0)) return false
  const width = Math.max(0, block.width ?? 0)
  // Full-width / near-full prose columns are not centered titles.
  if (width / block.pageWidth > 0.45) return false
  const center = block.x + width / 2
  const mid = block.pageWidth / 2
  return Math.abs(center - mid) <= block.pageWidth * Math.max(0, toleranceRatio)
}

/** Right-aligned when the box sits in the right half and is relatively narrow. */
export function isRightAlignedBlock(
  block: Pick<PdfLayoutBlock, 'x' | 'width' | 'pageWidth'>,
): boolean {
  if (!(block.pageWidth > 0)) return false
  const width = Math.max(0, block.width ?? 0)
  if (width / block.pageWidth > 0.55) return false
  const right = block.x + width
  return right / block.pageWidth >= 0.82 && block.x / block.pageWidth >= 0.45
}

export function resolvePdfLayoutAlign(
  block: Pick<PdfLayoutBlock, 'x' | 'width' | 'pageWidth' | 'align'>,
): 'left' | 'center' | 'right' {
  if (block.align) return block.align
  if (isCenteredBlock(block)) return 'center'
  if (isRightAlignedBlock(block)) return 'right'
  return 'left'
}

/**
 * Body-column left = lower quartile of x among non-tiny blocks.
 * Indent steps ~18pt (≈ nested list / clause shift on letter pages).
 */
export function enrichPdfLayoutIndentLevels(
  blocks: PdfLayoutBlock[],
  stepPt = 18,
): PdfLayoutBlock[] {
  if (blocks.length === 0) return blocks
  const xs = blocks
    .filter((block) => (block.width ?? 0) > 24 || block.text.trim().length >= 8)
    .map((block) => block.x)
    .sort((a, b) => a - b)
  if (xs.length === 0) return blocks
  const qIndex = Math.max(0, Math.floor((xs.length - 1) * 0.2))
  const bodyLeft = xs[qIndex]!
  return blocks.map((block) => {
    const delta = Math.max(0, block.x - bodyLeft)
    const level = Math.min(3, Math.floor(delta / Math.max(8, stepPt))) as 0 | 1 | 2 | 3
    return {
      ...block,
      align: resolvePdfLayoutAlign(block),
      indentLevel: level,
    }
  })
}

/**
 * Median positive baseline gap (PDF points) between consecutive top-to-bottom lines.
 * Used as the Mirror line-rhythm grid.
 */
export function medianPdfLayoutLineGap(blocks: PdfLayoutBlock[]): number | null {
  if (blocks.length < 2) return null
  const sorted = [...blocks].sort((left, right) => {
    const topLeft = left.pageHeight - left.y - (left.height ?? 0)
    const topRight = right.pageHeight - right.y - (right.height ?? 0)
    return topLeft - topRight
  })
  const gaps: number[] = []
  for (let index = 1; index < sorted.length; index += 1) {
    const prev = sorted[index - 1]!
    const next = sorted[index]!
    const prevBottom = prev.pageHeight - prev.y
    const nextTop = next.pageHeight - next.y - (next.height ?? 0)
    const gap = nextTop - prevBottom
    if (gap > 0.5 && gap < 80) gaps.push(gap)
  }
  if (gaps.length === 0) return null
  gaps.sort((a, b) => a - b)
  return gaps[Math.floor(gaps.length / 2)] ?? null
}
