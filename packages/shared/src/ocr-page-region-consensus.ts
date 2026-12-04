/**
 * Cross-page letterhead/footer consensus for dual-pane OCR previews.
 * Real headers/footers repeat across pages; section titles do not.
 */

import {
  lineLooksFooter,
  lineLooksLetterhead,
  normalizeOcrRegionLine,
  type OcrPageRegionConsensus,
} from './ocr-page-region-detect.js'
import { segmentOcrPageRegions } from './ocr-page-regions.js'

function nonEmptyLines(text: string): string[] {
  return text
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
}

/** Conservative leading/trailing candidates before majority vote. */
export function extractOcrRegionCandidates(text: string): {
  headerLines: string[]
  footerLines: string[]
} {
  const regions = segmentOcrPageRegions(text)
  if (regions.header || regions.footer) {
    return {
      headerLines: nonEmptyLines(regions.header),
      footerLines: nonEmptyLines(regions.footer),
    }
  }

  // No strict single-page hit — still gather soft candidates for intersection.
  const lines = nonEmptyLines(text)
  const headerLines: string[] = []
  for (const line of lines.slice(0, 10)) {
    if (!lineLooksLetterhead(line)) break
    headerLines.push(line)
  }
  const footerLines: string[] = []
  for (let index = lines.length - 1; index >= 0 && footerLines.length < 10; index -= 1) {
    const line = lines[index] ?? ''
    if (!lineLooksFooter(line)) break
    footerLines.unshift(line)
  }
  return { headerLines, footerLines }
}

function majorityLineConsensus(
  pageLineSets: string[][],
  minPages: number,
): string[] {
  const pageCount = pageLineSets.length
  if (pageCount < minPages) return []
  const threshold = Math.max(2, Math.ceil(pageCount * 0.6))
  const counts = new Map<string, { count: number; sample: string; orderSum: number }>()

  for (const lines of pageLineSets) {
    const seen = new Set<string>()
    lines.forEach((line, order) => {
      const key = normalizeOcrRegionLine(line)
      if (!key || seen.has(key)) return
      seen.add(key)
      const prev = counts.get(key)
      if (prev) {
        prev.count += 1
        prev.orderSum += order
      } else {
        counts.set(key, { count: 1, sample: line, orderSum: order })
      }
    })
  }

  return [...counts.entries()]
    .filter(([, value]) => value.count >= threshold)
    .sort((left, right) => {
      const leftAvg = left[1].orderSum / left[1].count
      const rightAvg = right[1].orderSum / right[1].count
      return leftAvg - rightAvg
    })
    .map(([, value]) => value.sample)
}

/**
 * Build shared header/footer from ≥2 page texts. Returns null when there is
 * not enough agreement (caller should keep strict single-page rules).
 */
export function computeOcrPageRegionConsensus(
  pageTexts: string[],
): OcrPageRegionConsensus | null {
  const usable = pageTexts.map((text) => text.trim()).filter(Boolean)
  if (usable.length < 2) return null

  const candidates = usable.map(extractOcrRegionCandidates)
  const headerLines = majorityLineConsensus(
    candidates.map((item) => item.headerLines),
    2,
  )
  const footerLines = majorityLineConsensus(
    candidates.map((item) => item.footerLines),
    2,
  )

  if (headerLines.length < 2 && footerLines.length < 2) return null
  return {
    header: headerLines.join('\n').trim(),
    footer: footerLines.join('\n').trim(),
  }
}

/** In-memory consensus for a progressive parse session (renderer or main). */
const sessions = new Map<
  string,
  { pageTexts: Map<number, string>; consensus: OcrPageRegionConsensus | null }
>()

export function clearOcrRegionConsensusSession(sessionKey: string): void {
  sessions.delete(sessionKey)
}

export function getOcrRegionConsensus(sessionKey: string): OcrPageRegionConsensus | null {
  return sessions.get(sessionKey)?.consensus ?? null
}

/**
 * Record a page's OCR text and recompute consensus when ≥2 pages are present.
 * Returns the latest consensus (may be null until enough pages agree).
 */
export function updateOcrRegionConsensusSession(
  sessionKey: string,
  pageNumber: number,
  text: string,
): OcrPageRegionConsensus | null {
  if (!sessionKey.trim()) return null
  let session = sessions.get(sessionKey)
  if (!session) {
    session = { pageTexts: new Map(), consensus: null }
    sessions.set(sessionKey, session)
  }
  const trimmed = text.trim()
  if (trimmed) session.pageTexts.set(pageNumber, trimmed)
  else session.pageTexts.delete(pageNumber)

  const pages = [...session.pageTexts.entries()]
    .sort((left, right) => left[0] - right[0])
    .map(([, value]) => value)
  session.consensus = computeOcrPageRegionConsensus(pages)
  return session.consensus
}
