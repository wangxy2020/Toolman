/**
 * Merge OCR text from vertical page bands (top → mid → bottom).
 * Geometry comes from image crops; this only joins and de-dupes seam overlap.
 */

import { collapseConsecutiveDuplicateBlocks, stripMatchingBlock } from './ocr-page-region-dedupe.js'
import { normalizeOcrRegionLine } from './ocr-page-region-detect.js'

export interface OcrPageBandTexts {
  header: string
  body: string
  footer: string
}

/** Default vertical fractions of the page image (top / bottom). */
export const OCR_PAGE_HEADER_BAND_RATIO = 0.18
export const OCR_PAGE_FOOTER_BAND_RATIO = 0.14
/** Overlap so cropped lines are not bisected. */
export const OCR_PAGE_BAND_OVERLAP_RATIO = 0.03

function nonEmptyLines(text: string): string[] {
  return text
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
}

/** Drop leading lines of `next` that already end `prev` (band seam overlap). */
export function stripLeadingOverlap(prev: string, next: string): string {
  const prevLines = nonEmptyLines(prev)
  const nextLines = next.replace(/\r\n/g, '\n').split('\n')
  if (prevLines.length === 0 || nextLines.length === 0) return next.trim()

  const prevNorm = prevLines.map(normalizeOcrRegionLine)
  let drop = 0
  const maxLook = Math.min(12, prevNorm.length, nonEmptyLines(next).length)
  for (let size = maxLook; size >= 1; size -= 1) {
    const tail = prevNorm.slice(-size)
    const head: string[] = []
    let cursor = 0
    while (head.length < size && cursor < nextLines.length) {
      const line = nextLines[cursor] ?? ''
      cursor += 1
      if (!line.trim()) continue
      head.push(normalizeOcrRegionLine(line))
    }
    if (head.length === size && head.every((line, index) => line === tail[index])) {
      drop = cursor
      break
    }
  }
  if (drop <= 0) return next.trim()
  return nextLines.slice(drop).join('\n').trim()
}

/**
 * Join band OCR results in visual reading order and collapse seam / full duplicates.
 */
export function mergeOcrPageBandTexts(bands: OcrPageBandTexts): string {
  const header = bands.header.trim()
  let body = bands.body.trim()
  let footer = bands.footer.trim()

  if (header) body = stripLeadingOverlap(header, body)
  if (footer) {
    // Prefer footer band for trailing address lines that also leaked into body.
    body = stripMatchingBlock(body, footer)
    const bodyTail = stripLeadingOverlap(body, footer)
    // If footer was entirely contained in body, stripMatchingBlock already removed it.
    footer = bodyTail === footer.trim() ? footer : bodyTail || footer
  }

  const merged = [header, body, footer].filter((part) => part.trim()).join('\n\n').trim()
  return collapseConsecutiveDuplicateBlocks(merged)
}

/** Pixel Y ranges for header / body / footer crops (image top = 0). */
export function resolveOcrPageBandRanges(
  height: number,
  options?: {
    headerRatio?: number
    footerRatio?: number
    overlapRatio?: number
  },
): { header: [number, number]; body: [number, number]; footer: [number, number] } {
  const safeHeight = Math.max(1, Math.floor(height))
  const headerRatio = options?.headerRatio ?? OCR_PAGE_HEADER_BAND_RATIO
  const footerRatio = options?.footerRatio ?? OCR_PAGE_FOOTER_BAND_RATIO
  const overlapRatio = options?.overlapRatio ?? OCR_PAGE_BAND_OVERLAP_RATIO

  const headerEnd = Math.max(1, Math.round(safeHeight * headerRatio))
  const footerStart = Math.min(safeHeight - 1, Math.round(safeHeight * (1 - footerRatio)))
  const overlap = Math.max(1, Math.round(safeHeight * overlapRatio))

  const bodyStart = Math.max(0, headerEnd - overlap)
  const bodyEnd = Math.min(safeHeight, footerStart + overlap)

  return {
    header: [0, Math.min(safeHeight, headerEnd + overlap)],
    body: [bodyStart, Math.max(bodyStart + 1, bodyEnd)],
    footer: [Math.max(0, footerStart - overlap), safeHeight],
  }
}
