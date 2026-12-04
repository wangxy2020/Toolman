/** Peel / extract letterhead and footer line clusters from OCR page text. */

import {
  FOOTER_HINT,
  blockLooksLikeLetterAddressee,
  blockLooksLikeLetterhead,
  lineLooksFooter,
  lineLooksLetterhead,
  lineLooksLetterSalutationOrSubject,
  lineLooksPolicyMeta,
  lineLooksStrongFooter,
  normalizeOcrRegionLine,
  trimLetterheadToHints,
} from './ocr-page-region-detect.js'

/** True when a footer-looking cluster is really the letter recipient (TANESCO etc.). */
function footerClusterLooksLikeLetterAddressee(
  lines: string[],
  start: number,
  footer: string[],
): boolean {
  if (blockLooksLikeLetterAddressee(footer.join('\n'))) return true
  const preceding: string[] = []
  for (let index = start - 1; index >= 0 && preceding.length < 3; index -= 1) {
    const line = (lines[index] ?? '').trim()
    if (!line) continue
    preceding.unshift(line)
  }
  return blockLooksLikeLetterAddressee([...preceding, ...footer].join('\n'))
}

export function peelTrailingFooter(lines: string[]): { rest: string[]; footer: string[] } {
  let end = lines.length
  while (end > 0 && !lines[end - 1]?.trim()) end -= 1
  if (end === 0) return { rest: lines, footer: [] }

  let index = end - 1
  let footerHits = 0
  let strongHits = 0
  while (index >= 0) {
    const line = lines[index] ?? ''
    if (!line.trim()) {
      index -= 1
      continue
    }
    if (!lineLooksFooter(line)) break
    footerHits += 1
    if (lineLooksStrongFooter(line)) strongHits += 1
    index -= 1
  }
  const cut = index + 1
  const footer = lines.slice(cut, end)
  const cluster = footer.join('\n')
  const hasFooterHint = FOOTER_HINT.test(cluster)
  if (strongHits === 0 && !hasFooterHint) return { rest: lines, footer: [] }
  if (footerHits < 2 && !(footerHits === 1 && hasFooterHint)) {
    return { rest: lines, footer: [] }
  }
  if (footerClusterLooksLikeLetterAddressee(lines, cut, footer)) {
    return { rest: lines, footer: [] }
  }
  let restEnd = cut
  while (restEnd < end && !lines[restEnd]?.trim()) restEnd += 1
  return { rest: lines.slice(0, restEnd), footer: lines.slice(restEnd) }
}

export function peelTrailingLetterhead(lines: string[]): { rest: string[]; header: string[] } {
  let end = lines.length
  while (end > 0 && !lines[end - 1]?.trim()) end -= 1
  if (end === 0) return { rest: lines, header: [] }

  let index = end - 1
  let sawLetterhead = false
  while (index >= 0) {
    const line = lines[index] ?? ''
    if (!line.trim()) {
      index -= 1
      continue
    }
    if (
      lineLooksPolicyMeta(line) ||
      lineLooksLetterSalutationOrSubject(line) ||
      !lineLooksLetterhead(line)
    ) {
      break
    }
    sawLetterhead = true
    index -= 1
  }
  if (!sawLetterhead) return { rest: lines, header: [] }

  let cut = index + 1
  while (cut < end && !lines[cut]?.trim()) cut += 1
  const header = trimLetterheadToHints(lines.slice(cut, end))
  if (!blockLooksLikeLetterhead(header.join('\n'))) return { rest: lines, header: [] }
  return { rest: lines.slice(0, cut), header }
}

export function peelLeadingLetterhead(lines: string[]): { header: string[]; rest: string[] } {
  let start = 0
  while (start < lines.length && !lines[start]?.trim()) start += 1
  if (start >= lines.length) return { header: [], rest: lines }

  let index = start
  let sawLetterhead = false
  while (index < lines.length) {
    const line = lines[index] ?? ''
    if (!line.trim()) {
      // OCR often inserts blanks between crest lines — keep scanning like mid-page peel.
      const next = lines[index + 1] ?? ''
      if (
        next.trim() &&
        lineLooksLetterhead(next) &&
        !lineLooksPolicyMeta(next) &&
        !lineLooksLetterSalutationOrSubject(next)
      ) {
        index += 1
        continue
      }
      break
    }
    if (
      lineLooksPolicyMeta(line) ||
      lineLooksLetterSalutationOrSubject(line) ||
      !lineLooksLetterhead(line)
    ) {
      break
    }
    sawLetterhead = true
    index += 1
  }
  if (!sawLetterhead) return { header: [], rest: lines }
  const header = trimLetterheadToHints(lines.slice(start, index))
  if (!blockLooksLikeLetterhead(header.join('\n'))) return { header: [], rest: lines }

  let restStart = start
  const wanted = header.map((line) => line.trim()).filter(Boolean)
  let matched = 0
  while (restStart < lines.length && matched < wanted.length) {
    const line = lines[restStart] ?? ''
    if (!line.trim()) {
      restStart += 1
      continue
    }
    if (normalizeOcrRegionLine(line) !== normalizeOcrRegionLine(wanted[matched] ?? '')) break
    matched += 1
    restStart += 1
  }
  while (restStart < lines.length && !lines[restStart]?.trim()) restStart += 1
  return { header, rest: lines.slice(restStart) }
}

/**
 * Pull an address/contact footer that OCR left above trailing noise (stamps,
 * page marks) instead of as a clean trailing cluster.
 */
export function extractMidPageFooter(lines: string[]): { footer: string[]; rest: string[] } {
  let best: { start: number; end: number; footer: string[] } | null = null
  let index = 0
  while (index < lines.length) {
    while (index < lines.length && !lines[index]?.trim()) index += 1
    if (index >= lines.length) break
    if (!lineLooksFooter(lines[index] ?? '')) {
      index += 1
      continue
    }
    const start = index
    let strongHits = 0
    let footerHits = 0
    while (index < lines.length) {
      const line = lines[index] ?? ''
      if (!line.trim()) {
        const next = lines[index + 1] ?? ''
        if (next.trim() && lineLooksFooter(next)) {
          index += 1
          continue
        }
        break
      }
      if (!lineLooksFooter(line)) break
      footerHits += 1
      if (lineLooksStrongFooter(line)) strongHits += 1
      index += 1
    }
    const footer = lines.slice(start, index)
    const cluster = footer.join('\n')
    const hasFooterHint = FOOTER_HINT.test(cluster)
    if (
      (strongHits > 0 || hasFooterHint) &&
      (footerHits >= 2 || (footerHits === 1 && hasFooterHint)) &&
      !footerClusterLooksLikeLetterAddressee(lines, start, footer)
    ) {
      if (!best || footerHits >= best.footer.filter((line) => line.trim()).length) {
        best = { start, end: index, footer }
      }
    }
  }
  if (!best) return { footer: [], rest: lines }
  return {
    footer: best.footer,
    rest: [...lines.slice(0, best.start), ...lines.slice(best.end)],
  }
}

/** Pull a crest that OCR dumped mid-page (after body meta / before a duplicate title). */
export function extractMidPageLetterhead(lines: string[]): { header: string[]; rest: string[] } {
  let best: { start: number; end: number; header: string[] } | null = null
  let index = 0
  while (index < lines.length) {
    while (index < lines.length && !lines[index]?.trim()) index += 1
    if (index >= lines.length) break
    if (
      lineLooksPolicyMeta(lines[index] ?? '') ||
      lineLooksLetterSalutationOrSubject(lines[index] ?? '') ||
      !lineLooksLetterhead(lines[index] ?? '')
    ) {
      index += 1
      continue
    }
    const start = index
    while (index < lines.length) {
      const line = lines[index] ?? ''
      if (!line.trim()) {
        const next = lines[index + 1] ?? ''
        if (
          next.trim() &&
          lineLooksLetterhead(next) &&
          !lineLooksPolicyMeta(next) &&
          !lineLooksLetterSalutationOrSubject(next)
        ) {
          index += 1
          continue
        }
        break
      }
      if (
        lineLooksPolicyMeta(line) ||
        lineLooksLetterSalutationOrSubject(line) ||
        !lineLooksLetterhead(line)
      ) {
        break
      }
      index += 1
    }
    const raw = lines.slice(start, index)
    const header = trimLetterheadToHints(raw)
    if (blockLooksLikeLetterhead(header.join('\n'))) {
      const score = header.filter((line) => line.trim()).length
      if (!best || score > best.header.filter((line) => line.trim()).length) {
        best = { start, end: index, header }
      }
    }
  }
  if (!best) return { header: [], rest: lines }
  return {
    header: best.header,
    rest: [...lines.slice(0, best.start), ...lines.slice(best.end)],
  }
}
