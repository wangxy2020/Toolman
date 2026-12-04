import {
  enrichPdfLayoutIndentLevels,
  inferFontWeightFromName,
  resolvePdfLayoutAlign,
  type PdfLayoutBlock,
} from '@toolman/shared'

export type PdfTextItem = {
  str?: string
  transform?: number[]
  width?: number
  height?: number
  /** pdf.js font resource name — used for weight heuristics. */
  fontName?: string
}

export interface PdfPageLayout {
  text: string
  /** Line-level blocks in PDF points (scale=1, bottom-left origin). */
  blocks: PdfLayoutBlock[]
}

type LayoutPart = {
  x: number
  text: string
  width: number
  height: number
  fontSize: number
  fontWeight: number
}

type LayoutLine = {
  y: number
  parts: LayoutPart[]
}

/**
 * Join same-baseline pdf.js fragments with gap-aware spaces.
 * Bare `join('')` produced ClaimForVehicleDetention-style smash.
 */
export function joinPdfLineParts(parts: LayoutPart[]): string {
  if (parts.length === 0) return ''
  let out = parts[0]!.text
  for (let index = 1; index < parts.length; index += 1) {
    const prev = parts[index - 1]!
    const next = parts[index]!
    if (!next.text) continue
    if (/\s$/.test(out) || /^\s/.test(next.text)) {
      out += next.text
      continue
    }
    const prevEnd = prev.x + Math.max(0, prev.width)
    const gap = next.x - prevEnd
    const avgChar = Math.max(
      prev.width / Math.max(1, Array.from(prev.text.trim()).length || 1),
      next.width / Math.max(1, Array.from(next.text.trim()).length || 1),
      Math.max(prev.height, next.height, 10) * 0.32,
    )
    // Visible horizontal gap → space (typical word break in text layer).
    if (gap > avgChar * 0.22) {
      out += ` ${next.text}`
      continue
    }
    // Touching fragments that look like TitleCase smash: "Claim"+"For".
    if (/[a-z0-9]$/.test(out) && /^[A-Z][a-z]/.test(next.text)) {
      out += ` ${next.text}`
      continue
    }
    out += next.text
  }
  return out
}

function dominantFontSize(parts: LayoutPart[]): number {
  const sizes = parts.map((part) => part.fontSize).filter((size) => size > 0)
  if (sizes.length === 0) return 0
  sizes.sort((a, b) => a - b)
  return sizes[Math.floor(sizes.length / 2)] ?? sizes[0]!
}

function dominantFontWeight(parts: LayoutPart[]): number {
  if (parts.length === 0) return 400
  // Prefer the heaviest span that covers a meaningful share of the line width.
  let best = parts[0]!
  let bestScore = 0
  for (const part of parts) {
    const score = part.fontWeight * Math.max(part.width, 1)
    if (score >= bestScore) {
      best = part
      bestScore = score
    }
  }
  return best.fontWeight
}

const EMAIL_LABEL_RE = /^\s*e-?mail\s*[:：]/i

/**
 * Letter templates sometimes embed an Email: run in a one-off font that never
 * paints (white / hidden). Drop those ghost contact lines when the font is
 * unique on the page and neighbors use a different shared face.
 */
export function isLikelyInvisiblePdfEmailItem(
  item: PdfTextItem,
  fontCounts: Map<string, number>,
): boolean {
  const text = typeof item.str === 'string' ? item.str.trim() : ''
  if (!text || !EMAIL_LABEL_RE.test(text)) return false
  const fontName = item.fontName?.trim()
  if (!fontName) return false
  // Only drop when this face appears once on the page (template ghost).
  return (fontCounts.get(fontName) ?? 0) === 1
}

function countPdfItemFonts(items: PdfTextItem[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const item of items) {
    const text = typeof item.str === 'string' ? item.str.trim() : ''
    const fontName = item.fontName?.trim()
    if (!text || !fontName) continue
    counts.set(fontName, (counts.get(fontName) ?? 0) + 1)
  }
  return counts
}

/**
 * Group pdf.js text items into reading-order lines with geometry + Mirror IR.
 * Coordinates: PDF points at viewport scale=1; y is baseline (bottom-left origin).
 */
export function extractPageTextWithLayout(
  items: PdfTextItem[],
  pageWidth: number,
  pageHeight: number,
): PdfPageLayout {
  const lines: LayoutLine[] = []
  const safeWidth = pageWidth > 0 ? pageWidth : 1
  const safeHeight = pageHeight > 0 ? pageHeight : 1
  const fontCounts = countPdfItemFonts(items)

  for (const item of items) {
    const text = typeof item.str === 'string' ? item.str : ''
    if (!text) continue
    if (isLikelyInvisiblePdfEmailItem(item, fontCounts)) continue
    const transform = item.transform
    const x = transform?.[4] ?? 0
    const y = Math.round((transform?.[5] ?? 0) * 2) / 2
    const fontHeight = Math.abs(transform?.[3] ?? 0)
    const height =
      typeof item.height === 'number' && item.height > 0
        ? item.height
        : fontHeight > 0
          ? fontHeight
          : 0
    const fontSize = fontHeight > 0 ? fontHeight : height > 0 ? height : 11
    const width =
      typeof item.width === 'number' && item.width > 0
        ? item.width
        : Math.max(0, text.length * Math.max(fontSize * 0.5, 1))
    const fontWeight = inferFontWeightFromName(item.fontName)
    let line = lines.find((entry) => Math.abs(entry.y - y) < 2)
    if (!line) {
      line = { y, parts: [] }
      lines.push(line)
    }
    line.parts.push({ x, text, width, height, fontSize, fontWeight })
  }

  // PDF y grows upward — sort top-to-bottom for reading order.
  lines.sort((left, right) => right.y - left.y)

  const rawBlocks: PdfLayoutBlock[] = []
  const textLines: string[] = []
  for (const line of lines) {
    line.parts.sort((left, right) => left.x - right.x)
    const text = joinPdfLineParts(line.parts)
    if (!text.trim()) continue
    textLines.push(text)
    const minX = line.parts[0]!.x
    const maxRight = Math.max(...line.parts.map((part) => part.x + part.width))
    const height = Math.max(0, ...line.parts.map((part) => part.height))
    const fontSize = dominantFontSize(line.parts)
    const fontWeight = dominantFontWeight(line.parts)
    const draft: PdfLayoutBlock = {
      text,
      x: minX,
      y: line.y,
      width: Math.max(0, maxRight - minX),
      ...(height > 0 ? { height } : {}),
      pageWidth: safeWidth,
      pageHeight: safeHeight,
      ...(fontSize > 0 ? { fontSize } : {}),
      fontWeight,
    }
    rawBlocks.push({
      ...draft,
      align: resolvePdfLayoutAlign(draft),
    })
  }

  return {
    text: textLines.join('\n'),
    blocks: enrichPdfLayoutIndentLevels(rawBlocks),
  }
}
