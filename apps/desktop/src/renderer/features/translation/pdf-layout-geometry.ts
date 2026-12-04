import {
  enrichPdfLayoutIndentLevels,
  isCenteredBlock,
  isLongProsePrefixDuplicate,
  lineLooksFooter,
  lineLooksLetterGreetingOrClosing,
  lineLooksLetterhead,
  lineLooksLetterSalutationOrSubject,
  medianPdfLayoutLineGap,
  normalizeOcrRegionLine,
  OCR_PAGE_FOOTER_BAND_RATIO,
  OCR_PAGE_HEADER_BAND_RATIO,
  peelOcrPageRegionHtml,
  resolvePdfLayoutAlign,
  type PdfLayoutBlock,
} from '@toolman/shared'
import {
  looksLikeLetterDateLine,
  looksLikeLetterRefLine,
  repairSmashedLatinWords,
} from './latin-word-spacing'
import { looksLikeTranslationSectionHeading } from './translation-paragraphs'

export type { PdfLayoutBlock }
export { isCenteredBlock }

export type GeometryLayoutRegion = 'header' | 'body' | 'footer'

/** Mirror display roles for letter + section hierarchy. */
export type GeometryDisplayRole =
  | 'body'
  | 'heading'
  | 'letter-re'
  | 'letter-subject'
  | 'letter-meta'
  | 'meta-row'
  | 'signature'

export type PreparedGeometryLayoutBlock = PdfLayoutBlock & {
  region: GeometryLayoutRegion
  role: GeometryDisplayRole
  /** Paired Date (or right meta) when role is meta-row. */
  metaRight?: string
  /** Page median line gap (pt) for rhythm — same for all blocks on a page. */
  lineGapPt?: number | null
}

export type LayoutBlockCssStyle = {
  left: string
  top: string
  width?: string
  height?: string
  fontSize?: string
  fontWeight?: number
  lineHeight?: number
  whiteSpace?: 'pre' | 'pre-wrap'
  textAlign: 'center' | 'left' | 'right' | 'justify'
}

function blockTopPt(block: Pick<PdfLayoutBlock, 'y' | 'height' | 'pageHeight'>): number {
  const pageHeight = Math.max(1, block.pageHeight)
  const height = Math.max(0, block.height ?? 0)
  return pageHeight - block.y - height
}

function blockBottomPt(block: Pick<PdfLayoutBlock, 'y' | 'height' | 'pageHeight'>): number {
  return blockTopPt(block) + Math.max(block.height ?? 0, 8)
}

/** Weight ladder: PDF weight, with role floors for Re/heading/signature. */
export function resolveMirrorFontWeight(
  block: Pick<PdfLayoutBlock, 'fontWeight' | 'fontSize'>,
  role: GeometryDisplayRole,
): number {
  const fromPdf = block.fontWeight ?? 400
  if (role === 'letter-re' || role === 'heading') return Math.max(fromPdf, 700)
  if (role === 'letter-subject') return Math.max(fromPdf, 600)
  if (role === 'signature') return Math.max(fromPdf, 500)
  // Larger-than-body type that PDF already marked heavy.
  if ((block.fontSize ?? 0) >= 13 && fromPdf >= 600) return Math.max(fromPdf, 700)
  return fromPdf
}

/**
 * CSS placement inside the PDF-matched page box (percent of page).
 * Prefers Mirror IR fontSize/weight/align; falls back to box-height cqi sizing.
 */
export function layoutBlockStyle(
  block: PdfLayoutBlock & { role?: GeometryDisplayRole; lineGapPt?: number | null },
): LayoutBlockCssStyle {
  const pageWidth = Math.max(1, block.pageWidth)
  const pageHeight = Math.max(1, block.pageHeight)
  const height = Math.max(0, block.height ?? 0)
  const topPt = pageHeight - block.y - height
  const lineCount = Math.max(
    1,
    block.text.split(/\n/).filter((line) => line.length > 0).length,
  )
  const heightRatio = height > 0 ? height / pageHeight : 0
  const fontPt = block.fontSize && block.fontSize > 0 ? block.fontSize : height / lineCount
  const fontFromWidth = fontPt > 0 ? fontPt / pageWidth : 0
  const align = resolvePdfLayoutAlign(block)
  const role = block.role ?? 'body'
  const fontWeight = resolveMirrorFontWeight(block, role)

  // Line rhythm: prefer page median gap / fontSize, clamped to readable band.
  let lineHeight = 1.25
  if (block.lineGapPt != null && fontPt > 0) {
    const natural = (fontPt + block.lineGapPt) / fontPt
    lineHeight = Math.max(1.12, Math.min(1.55, Math.round(natural * 100) / 100))
  } else if (role === 'letter-re' || role === 'heading') {
    lineHeight = 1.35
  }

  return {
    left: `${(block.x / pageWidth) * 100}%`,
    top: `${(topPt / pageHeight) * 100}%`,
    ...(block.width && block.width > 0
      ? { width: `${(block.width / pageWidth) * 100}%` }
      : {}),
    ...(heightRatio > 0 ? { height: `${heightRatio * 100}%` } : {}),
    ...(fontFromWidth > 0
      ? {
          fontSize: `calc(${fontFromWidth} * 100cqi * 0.92)`,
          lineHeight,
          fontWeight,
        }
      : { fontWeight, lineHeight }),
    whiteSpace: lineCount <= 1 ? 'pre' : 'pre-wrap',
    textAlign: align === 'center' ? 'center' : align === 'right' ? 'right' : 'left',
  }
}

function regionLineSet(region: string): Set<string> {
  const out = new Set<string>()
  for (const line of region.replace(/\r\n/g, '\n').split('\n')) {
    const key = normalizeOcrRegionLine(line)
    if (key) out.add(key)
  }
  return out
}

function textMatchesRegion(text: string, regionLines: Set<string>, regionBlob: string): boolean {
  const key = normalizeOcrRegionLine(text.replace(/\n+/g, ' '))
  if (!key) return false
  if (regionLines.has(key)) return true
  const blob = normalizeOcrRegionLine(regionBlob.replace(/\n+/g, ' '))
  if (blob && (blob.includes(key) || key.includes(blob))) return true
  const lines = text
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => normalizeOcrRegionLine(line))
    .filter(Boolean)
  if (lines.length >= 2 && lines.every((line) => regionLines.has(line))) return true
  return false
}

export function layoutBlockInHeaderBand(
  block: Pick<PdfLayoutBlock, 'y' | 'height' | 'pageHeight'>,
  ratio = OCR_PAGE_HEADER_BAND_RATIO,
): boolean {
  const pageHeight = Math.max(1, block.pageHeight)
  const height = Math.max(0, block.height ?? 0)
  const topFromTop = pageHeight - block.y - height
  return topFromTop / pageHeight <= Math.max(0, ratio)
}

export function layoutBlockInFooterBand(
  block: Pick<PdfLayoutBlock, 'y' | 'height' | 'pageHeight'>,
  ratio = OCR_PAGE_FOOTER_BAND_RATIO,
): boolean {
  const pageHeight = Math.max(1, block.pageHeight)
  const height = Math.max(0, block.height ?? 0)
  const centerFromBottom = block.y + height / 2
  return centerFromBottom / pageHeight <= Math.max(0, ratio)
}

/** Closing / signature band: lower page, right-biased, short lines. */
export function looksLikeSignatureBlock(block: PdfLayoutBlock): boolean {
  const trimmed = block.text.trim()
  if (!trimmed || trimmed.length > 96) return false
  if (/^(?:dear|re|subject|ref)\b/i.test(trimmed)) return false
  const pageHeight = Math.max(1, block.pageHeight)
  const topFromTop = blockTopPt(block) / pageHeight
  if (topFromTop < 0.62) return false
  const midX = block.x + (block.width ?? 0) / 2
  if (midX / Math.max(1, block.pageWidth) < 0.42) return false
  if (
    /^(?:yours|sincerely|faithfully|regards|best\s+regards|thanks|thank\s+you)\b/i.test(trimmed)
  ) {
    return true
  }
  // Name / title lines in the signature corner (short, not a full sentence).
  if (!/[.!?。]$/.test(trimmed) && trimmed.length <= 48 && !/^\d/.test(trimmed)) {
    return true
  }
  return false
}

function classifyGeometryBlock(
  block: PdfLayoutBlock,
  headerLines: Set<string>,
  footerLines: Set<string>,
  headerBlob: string,
  footerBlob: string,
): GeometryLayoutRegion {
  const text = block.text.trim()
  if (!text) return 'body'
  if (footerBlob && textMatchesRegion(text, footerLines, footerBlob)) return 'footer'
  if (headerBlob && textMatchesRegion(text, headerLines, headerBlob)) return 'header'

  const firstLine = text.split('\n').map((line) => line.trim()).find(Boolean) ?? text
  if (layoutBlockInFooterBand(block) && lineLooksFooter(firstLine)) return 'footer'
  if (layoutBlockInHeaderBand(block) && lineLooksLetterhead(firstLine)) return 'header'
  return 'body'
}

function resolveGeometryDisplayRole(block: PdfLayoutBlock): GeometryDisplayRole {
  const trimmed = block.text.trim()
  if (/^(?:re)\s*[:：]/i.test(trimmed)) return 'letter-re'
  if (/^(?:subject|事由|主题)\s*[:：]/i.test(trimmed)) return 'letter-subject'
  // Dear / Yours faithfully are body copy; Re/Subject/Attn stay letter-meta.
  if (
    lineLooksLetterSalutationOrSubject(trimmed) &&
    !lineLooksLetterGreetingOrClosing(trimmed)
  ) {
    return 'letter-meta'
  }
  if (looksLikeTranslationSectionHeading(trimmed)) return 'heading'
  // PDF-bold + larger type often marks section titles without "1. " markers.
  if (
    (block.fontWeight ?? 400) >= 700 &&
    (block.fontSize ?? 0) >= 12 &&
    trimmed.length <= 90 &&
    !/[.!?。]$/.test(trimmed)
  ) {
    return 'heading'
  }
  if (looksLikeSignatureBlock(block)) return 'signature'
  return 'body'
}

function layoutBlocksNearlyDuplicate(earlier: string, later: string): boolean {
  const a = normalizeOcrRegionLine(earlier.replace(/\n+/g, ' '))
  const b = normalizeOcrRegionLine(later.replace(/\n+/g, ' '))
  if (!a || !b) return false
  if (a === b) return true
  if (a.length >= 80 && b.length >= 80) return isLongProsePrefixDuplicate(earlier, later)
  return false
}

/** Pair same-baseline Ref (left) + Date (right) into one meta-row block. */
export function pairLetterMetaRowBlocks(blocks: PdfLayoutBlock[]): PdfLayoutBlock[] {
  if (blocks.length < 2) return blocks
  const used = new Set<number>()
  const out: PdfLayoutBlock[] = []
  for (let index = 0; index < blocks.length; index += 1) {
    if (used.has(index)) continue
    const block = blocks[index]!
    const text = block.text.trim()
    let paired: PdfLayoutBlock | null = null
    let pairIndex = -1
    for (let other = index + 1; other < blocks.length; other += 1) {
      if (used.has(other)) continue
      const candidate = blocks[other]!
      if (Math.abs(block.y - candidate.y) > 4) continue
      const otherText = candidate.text.trim()
      const leftIsRef = looksLikeLetterRefLine(text) && looksLikeLetterDateLine(otherText)
      const leftIsDate = looksLikeLetterDateLine(text) && looksLikeLetterRefLine(otherText)
      if (!leftIsRef && !leftIsDate) continue
      const left = leftIsRef ? block : candidate
      const right = leftIsRef ? candidate : block
      const minX = Math.min(left.x, right.x)
      const maxRight = Math.max(
        left.x + (left.width ?? 0),
        right.x + (right.width ?? 0),
      )
      paired = {
        ...left,
        text: `${left.text.trim()}\n\u001e${right.text.trim()}`,
        x: minX,
        width: Math.max(0, maxRight - minX),
        height: Math.max(left.height ?? 0, right.height ?? 0) || left.height,
      }
      pairIndex = other
      break
    }
    if (paired && pairIndex >= 0) {
      used.add(index)
      used.add(pairIndex)
      out.push(paired)
      continue
    }
    out.push(block)
  }
  return out
}

/**
 * Nudge later blocks down when absolute bands would paint on top of each other.
 * Uses page line-gap rhythm when available so Mirror spacing stays even.
 */
export function separateVerticallyOverlappingBlocks(
  blocks: PdfLayoutBlock[],
  minGapPt = 1.5,
): PdfLayoutBlock[] {
  if (blocks.length <= 1) return blocks
  const sorted = [...blocks].sort((left, right) => {
    const dy = blockTopPt(left) - blockTopPt(right)
    if (Math.abs(dy) > 0.5) return dy
    return left.x - right.x
  })
  const out: PdfLayoutBlock[] = []
  let lastBottom = -Infinity
  for (const block of sorted) {
    const height = Math.max(block.height ?? 0, 8)
    let top = blockTopPt({ ...block, height })
    if (Number.isFinite(lastBottom) && top < lastBottom + minGapPt) {
      top = lastBottom + minGapPt
      const pageHeight = Math.max(1, block.pageHeight)
      const newY = pageHeight - top - height
      out.push({ ...block, y: newY, height })
      lastBottom = top + height
      continue
    }
    out.push({ ...block, height: block.height ?? height })
    lastBottom = Math.max(lastBottom, blockBottomPt({ ...block, height }))
  }
  return out
}

/**
 * Display-only prep for absolute PDF geometry (P0–P2 Mirror):
 * - repair smashed Latin tokens
 * - enrich indent / align when missing
 * - pair Ref/Date rows
 * - collapse near-duplicates + separate overlaps (gap from line rhythm)
 * - tag header/footer + roles (Re/Subject/heading/signature)
 */
export function prepareGeometryLayoutBlocks(
  blocks: PdfLayoutBlock[],
  displayText?: string,
): PreparedGeometryLayoutBlock[] {
  if (blocks.length === 0) return []

  const peeled = displayText?.trim() ? peelOcrPageRegionHtml(displayText) : null
  const headerBlob = peeled?.header?.trim() ?? ''
  const footerBlob = peeled?.footer?.trim() ?? ''
  const headerLines = regionLineSet(headerBlob)
  const footerLines = regionLineSet(footerBlob)

  const spaced = blocks.map((block) => ({
    ...block,
    text: repairSmashedLatinWords(block.text),
  }))
  const withIndent = enrichPdfLayoutIndentLevels(spaced)
  const paired = pairLetterMetaRowBlocks(withIndent)

  const kept: PdfLayoutBlock[] = []
  for (const block of paired) {
    const text = block.text.trim()
    if (!text) continue
    const compareText = text.includes('\n\u001e') ? text.split('\n\u001e')[0]! : text
    const duplicate = kept.some((prior) => {
      const priorText = prior.text.includes('\n\u001e')
        ? prior.text.split('\n\u001e')[0]!
        : prior.text
      return layoutBlocksNearlyDuplicate(priorText, compareText)
    })
    if (duplicate) continue
    kept.push(block)
  }

  const lineGapPt = medianPdfLayoutLineGap(kept)
  const minGap = lineGapPt != null ? Math.max(1.2, Math.min(4, lineGapPt * 0.35)) : 1.5
  const separated = separateVerticallyOverlappingBlocks(kept, minGap)

  return separated.map((block) => {
    const region = classifyGeometryBlock(
      block,
      headerLines,
      footerLines,
      headerBlob,
      footerBlob,
    )
    if (block.text.includes('\n\u001e')) {
      const [left, right] = block.text.split('\n\u001e')
      return {
        ...block,
        text: (left ?? '').trim(),
        metaRight: (right ?? '').trim(),
        region,
        role: 'meta-row' as const,
        lineGapPt,
      }
    }
    // Signature closings often sit in the footer band — still tag them.
    const role =
      region === 'header'
        ? 'body'
        : looksLikeSignatureBlock(block)
          ? 'signature'
          : region === 'body'
            ? resolveGeometryDisplayRole(block)
            : 'body'
    return {
      ...block,
      region,
      role,
      lineGapPt,
    }
  })
}
