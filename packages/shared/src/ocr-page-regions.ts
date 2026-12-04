/**
 * Segment OCR page text into letterhead / body / footer and restore reading order.
 * Prefer cross-page consensus when ≥2 pages share a crest/address block.
 * Layout-only: do not run spatial band OCR here (that stays an optional utility).
 */

import {
  normalizeOcrRegionLine,
  regionsNearlyEqual,
  type OcrPageRegionConsensus,
  type OcrPageRegions,
} from './ocr-page-region-detect.js'
import {
  collapseRepeatedMultiLineBlocks,
  dedupeBodyAgainstRegions,
} from './ocr-page-region-dedupe.js'
import {
  extractMidPageFooter,
  extractMidPageLetterhead,
  peelLeadingLetterhead,
  peelTrailingFooter,
  peelTrailingLetterhead,
} from './ocr-page-region-peel.js'
import { peelOcrPageRegionHtml, wrapOcrPageRegionsParts } from './ocr-page-region-html.js'

export type { OcrPageRegionConsensus, OcrPageRegions } from './ocr-page-region-detect.js'
export {
  blockLooksLikeLetterAddressee,
  lineLooksFooter,
  lineLooksLetterAddressee,
  lineLooksLetterGreetingOrClosing,
  lineLooksLetterhead,
  lineLooksLetterSalutationOrSubject,
  lineLooksPolicyMeta,
  normalizeOcrRegionLine,
} from './ocr-page-region-detect.js'
export {
  collapseConsecutiveDuplicateBlocks,
  collapseRepeatedMultiLineBlocks,
  dedupeBodyAgainstRegions,
  isLongProsePrefixDuplicate,
} from './ocr-page-region-dedupe.js'
export { peelOcrPageRegionHtml, wrapOcrPageRegionsParts } from './ocr-page-region-html.js'
export {
  mergeOcrPageBandTexts,
  resolveOcrPageBandRanges,
  stripLeadingOverlap,
  OCR_PAGE_HEADER_BAND_RATIO,
  OCR_PAGE_FOOTER_BAND_RATIO,
  type OcrPageBandTexts,
} from './ocr-page-spatial.js'

/**
 * Match consensus lines only against lines present on this page.
 * Returns the page's own matched lines — never the consensus sample text.
 */
function matchConsensusEdge(
  lines: string[],
  consensus: string,
  fromStart: boolean,
): { matched: string[]; rest: string[] } {
  const wanted = consensus
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map(normalizeOcrRegionLine)
  if (wanted.length === 0) return { matched: [], rest: lines }

  const matched: string[] = []
  const working = [...lines]
  for (const want of fromStart ? wanted : [...wanted].reverse()) {
    if (fromStart) {
      while (working.length > 0 && !working[0]?.trim()) working.shift()
      const line = working[0]
      if (!line || normalizeOcrRegionLine(line) !== want) break
      matched.push(line)
      working.shift()
    } else {
      while (working.length > 0 && !working[working.length - 1]?.trim()) working.pop()
      const line = working[working.length - 1]
      if (!line || normalizeOcrRegionLine(line) !== want) break
      matched.unshift(line)
      working.pop()
    }
  }
  if (matched.length < Math.max(2, Math.ceil(wanted.length * 0.6))) {
    return { matched: [], rest: lines }
  }
  if (fromStart) {
    while (working.length > 0 && !working[0]?.trim()) working.shift()
  } else {
    while (working.length > 0 && !working[working.length - 1]?.trim()) working.pop()
  }
  return { matched, rest: working }
}

/** Single-page letterhead/footer peel — no cross-page consensus. */
function segmentOcrPageRegionsHeuristic(text: string): OcrPageRegions {
  const normalized = text.replace(/\r\n/g, '\n').trim()
  if (!normalized) return { header: '', body: '', footer: '' }

  const lines = normalized.split('\n')
  const leading = peelLeadingLetterhead(lines)
  let header = leading.header
  let working = leading.rest

  const peeledFooter = peelTrailingFooter(working)
  working = peeledFooter.rest
  let footer = peeledFooter.footer

  if (header.length === 0) {
    const peeledHeader = peelTrailingLetterhead(working)
    header = peeledHeader.header
    working = peeledHeader.rest
  } else {
    const peeledHeader = peelTrailingLetterhead(working)
    if (
      peeledHeader.header.length > 0 &&
      regionsNearlyEqual(peeledHeader.header.join('\n'), header.join('\n'))
    ) {
      working = peeledHeader.rest
    }
  }

  if (header.length === 0) {
    const mid = extractMidPageLetterhead(working)
    header = mid.header
    working = mid.rest
  } else {
    const mid = extractMidPageLetterhead(working)
    if (
      mid.header.length > 0 &&
      regionsNearlyEqual(mid.header.join('\n'), header.join('\n'))
    ) {
      working = mid.rest
    }
  }

  if (footer.length === 0) {
    const again = peelTrailingFooter(working)
    working = again.rest
    footer = again.footer
  }
  if (footer.length === 0) {
    const midFooter = extractMidPageFooter(working)
    footer = midFooter.footer
    working = midFooter.rest
  }

  const headerText = header.join('\n').trim()
  const footerText = footer.join('\n').trim()
  return {
    header: headerText,
    body: dedupeBodyAgainstRegions(working.join('\n').trim(), headerText, footerText),
    footer: footerText,
  }
}

/**
 * Apply consensus only by matching/relocating lines that exist on this page.
 * Never inject consensus.header/footer strings that were not found in page OCR
 * (that was a source of phantom cross-page text).
 */
function segmentWithConsensus(text: string, consensus: OcrPageRegionConsensus): OcrPageRegions {
  const lines = text.replace(/\r\n/g, '\n').trim().split('\n')
  let working = lines
  let header = ''
  let footer = ''

  if (consensus.header.trim()) {
    const head = matchConsensusEdge(working, consensus.header, true)
    if (head.matched.length > 0) {
      header = head.matched.join('\n').trim()
      working = head.rest
    } else {
      const trailing = matchConsensusEdge(working, consensus.header, false)
      if (trailing.matched.length > 0) {
        header = trailing.matched.join('\n').trim()
        working = trailing.rest
      }
    }
  }

  if (consensus.footer.trim()) {
    const foot = matchConsensusEdge(working, consensus.footer, false)
    if (foot.matched.length > 0) {
      footer = foot.matched.join('\n').trim()
      working = foot.rest
    }
  }

  let body = working.join('\n').trim()

  // Gaps: peel only lines present on this page — never promote consensus samples.
  if (!header || !footer) {
    const peeled = segmentOcrPageRegionsHeuristic(body)
    if (!header && peeled.header) header = peeled.header
    if (!footer && peeled.footer) footer = peeled.footer
    body = peeled.body
  }

  return {
    header,
    body: dedupeBodyAgainstRegions(body, header, footer),
    footer,
  }
}

export function segmentOcrPageRegions(
  text: string,
  consensus?: OcrPageRegionConsensus | null,
): OcrPageRegions {
  const normalized = text.replace(/\r\n/g, '\n').trim()
  if (!normalized) return { header: '', body: '', footer: '' }

  if (consensus && (consensus.header.trim() || consensus.footer.trim())) {
    return segmentWithConsensus(normalized, consensus)
  }

  return segmentOcrPageRegionsHeuristic(normalized)
}

export function relocateMisplacedOcrHeader(
  text: string,
  consensus?: OcrPageRegionConsensus | null,
): string {
  const { header, body, footer } = segmentOcrPageRegions(text, consensus)
  return collapseRepeatedMultiLineBlocks(
    [header, body, footer].filter((part) => part.trim()).join('\n\n').trim(),
  )
}

/**
 * Wrap header/footer for muted display. Prefer existing HTML markers so the
 * display path cannot peel markers and then re-segment the same regions twice.
 */
export function wrapOcrPageRegionsHtml(
  text: string,
  consensus?: OcrPageRegionConsensus | null,
): string {
  const marked = peelOcrPageRegionHtml(text)
  if (marked && (marked.header || marked.footer)) {
    return wrapOcrPageRegionsParts(marked)
  }
  return wrapOcrPageRegionsParts(segmentOcrPageRegions(text, consensus))
}
