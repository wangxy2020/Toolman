import { normalizeOcrRegionLine, regionsNearlyEqual } from './ocr-page-region-detect.js'

/** Consecutive identical paragraphs. */
const DUPLICATE_BLOCK_MIN_CHARS = 80
/** Non-consecutive near-duplicates (glm-ocr often re-emits mid-page). */
const REPEATED_BLOCK_MIN_CHARS = 120
/** Long prose eligible for shared-prefix collapse. */
const LONG_PROSE_MIN_CHARS = 120
/**
 * Required shared prefix as a fraction of the shorter text.
 * Must be high: NIC clauses often share a ~200-char boilerplate opener
 * ("In consideration of the insured having paid…") then diverge into
 * different operative sentences — those must NOT collapse.
 */
const PREFIX_MATCH_RATIO = 0.85
/** Numbered clause body prefix used to detect truncated re-emits. */
const CLAUSE_PREFIX_CHARS = 60

export function stripMatchingBlock(body: string, block: string): string {
  const target = block.trim()
  if (!target || !body.trim()) return body
  const bodyLines = body.replace(/\r\n/g, '\n').split('\n')
  const blockLines = target
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
  if (blockLines.length === 0) return body

  const normalizedBlock = blockLines.map(normalizeOcrRegionLine)
  const out: string[] = []
  let index = 0
  while (index < bodyLines.length) {
    let match = true
    let cursor = index
    for (const wanted of normalizedBlock) {
      while (cursor < bodyLines.length && !bodyLines[cursor]?.trim()) cursor += 1
      if (cursor >= bodyLines.length) {
        match = false
        break
      }
      if (normalizeOcrRegionLine(bodyLines[cursor] ?? '') !== wanted) {
        match = false
        break
      }
      cursor += 1
    }
    if (match) {
      index = cursor
      while (index < bodyLines.length && !bodyLines[index]?.trim()) index += 1
      continue
    }
    out.push(bodyLines[index] ?? '')
    index += 1
  }
  return out.join('\n').trim()
}

function sharedPrefixLength(left: string, right: string): number {
  const n = Math.min(left.length, right.length)
  let index = 0
  while (index < n && left[index] === right[index]) index += 1
  return index
}

function normalizeProseKey(text: string): string {
  return normalizeOcrRegionLine(text.replace(/\n+/g, ' '))
}

/**
 * Long prose treated as OCR re-emit only when one is essentially a prefix /
 * truncation of the other (≥ 85% of the shorter). Distinct clauses that only
 * share a boilerplate opener (e.g. two different "In consideration…" sentences)
 * must remain.
 */
export function isLongProsePrefixDuplicate(earlier: string, later: string): boolean {
  const a = normalizeProseKey(earlier)
  const b = normalizeProseKey(later)
  if (a.length < LONG_PROSE_MIN_CHARS || b.length < LONG_PROSE_MIN_CHARS) return false
  if (a === b) return true
  if (a.startsWith(b) || b.startsWith(a)) return true
  const shorter = Math.min(a.length, b.length)
  const need = Math.max(DUPLICATE_BLOCK_MIN_CHARS, Math.floor(shorter * PREFIX_MATCH_RATIO))
  return sharedPrefixLength(a, b) >= need
}

const NUMBERED_CLAUSE_RE = /^(?:\(([ivx]+|\d+)\)|([ivx]+|\d+)[.)])\s+/i

function numberedClauseParts(
  line: string,
): { marker: string; body: string; bodyPrefix: string } | null {
  const trimmed = line.trim()
  const match = NUMBERED_CLAUSE_RE.exec(trimmed)
  if (!match) return null
  const marker = (match[1] ?? match[2] ?? '').toLowerCase()
  if (!marker) return null
  const body = normalizeOcrRegionLine(trimmed.slice(match[0].length))
  if (body.length < 40) return null
  return {
    marker,
    body,
    bodyPrefix: body.slice(0, CLAUSE_PREFIX_CHARS),
  }
}

/** Same (i)/(ii)/(iii) marker + shared body prefix → truncated re-emit. */
export function isTruncatedNumberedClauseDuplicate(earlier: string, later: string): boolean {
  const a = numberedClauseParts(earlier)
  const b = numberedClauseParts(later)
  if (!a || !b || a.marker !== b.marker) return false
  const shorter = Math.min(a.body.length, b.body.length)
  const need = Math.min(CLAUSE_PREFIX_CHARS, Math.max(40, Math.floor(shorter * PREFIX_MATCH_RATIO)))
  return sharedPrefixLength(a.body, b.body) >= need
}

function blockKey(block: string): string {
  return block
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map(normalizeOcrRegionLine)
    .filter(Boolean)
    .join('\n')
}

function isSubstantialBlock(key: string, lineCount: number): boolean {
  return (
    (lineCount >= 2 && key.length >= DUPLICATE_BLOCK_MIN_CHARS) ||
    key.length >= REPEATED_BLOCK_MIN_CHARS
  )
}

function isBlockDuplicateOf(earlierKey: string, laterKey: string): boolean {
  if (earlierKey === laterKey) return true
  if (
    earlierKey.length >= DUPLICATE_BLOCK_MIN_CHARS &&
    (earlierKey.startsWith(laterKey) || laterKey.startsWith(earlierKey))
  ) {
    return true
  }
  if (isLongProsePrefixDuplicate(earlierKey, laterKey)) return true
  if (isTruncatedNumberedClauseDuplicate(earlierKey, laterKey)) return true
  return false
}

/** Collapse accidental OCR duplicate paragraphs (≥ ~80 chars identical back-to-back). */
export function collapseConsecutiveDuplicateBlocks(text: string): string {
  const normalized = text.replace(/\r\n/g, '\n').trim()
  if (!normalized) return ''
  const blocks = normalized.split(/\n{2,}/)
  const out: string[] = []
  for (const block of blocks) {
    const prev = out[out.length - 1]
    if (
      prev &&
      block.trim().length >= DUPLICATE_BLOCK_MIN_CHARS &&
      regionsNearlyEqual(prev, block)
    ) {
      continue
    }
    const prevLines = (prev ?? '').split('\n')
    const nextLines = block.split('\n')
    if (
      prev &&
      nextLines.length === 1 &&
      prevLines.length >= 1 &&
      (nextLines[0]?.trim().length ?? 0) >= DUPLICATE_BLOCK_MIN_CHARS &&
      (regionsNearlyEqual(prevLines[prevLines.length - 1] ?? '', nextLines[0] ?? '') ||
        isLongProsePrefixDuplicate(prevLines[prevLines.length - 1] ?? '', nextLines[0] ?? ''))
    ) {
      // Adjacent: prefer the longer/complete copy.
      const prevLine = prevLines[prevLines.length - 1] ?? ''
      const nextLine = nextLines[0] ?? ''
      if (normalizeProseKey(nextLine).length > normalizeProseKey(prevLine).length) {
        prevLines[prevLines.length - 1] = nextLine
        out[out.length - 1] = prevLines.join('\n')
      }
      continue
    }
    out.push(block)
  }
  return out.join('\n\n').trim()
}

/**
 * Remove later copies of substantial blocks that already appeared earlier on the page
 * (glm-ocr often re-emits title + opening clause after a sunk letterhead), even when
 * other content sits between the duplicates.
 */
export function collapseRepeatedMultiLineBlocks(text: string): string {
  const normalized = text.replace(/\r\n/g, '\n').trim()
  if (!normalized) return ''
  const blocks = normalized.split(/\n{2,}/)
  const seen: string[] = []
  const out: string[] = []
  for (const block of blocks) {
    const lines = block
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
    const key = blockKey(block)
    const substantial = isSubstantialBlock(key, lines.length)

    // Adjacent: keep longer/complete copy when prefix-duplicate.
    if (substantial && out.length > 0) {
      const prevKey = blockKey(out[out.length - 1] ?? '')
      if (prevKey && isBlockDuplicateOf(prevKey, key)) {
        if (key.length > prevKey.length) {
          out[out.length - 1] = block
          const seenIndex = seen.findIndex((item) => item === prevKey)
          if (seenIndex >= 0) seen[seenIndex] = key
          else seen.push(key)
        }
        continue
      }
    }

    if (substantial && seen.some((prev) => isBlockDuplicateOf(prev, key))) {
      continue
    }
    if (substantial) seen.push(key)
    out.push(block)
  }
  return collapseLongProseAndClauseLines(collapseRepeatedLineRuns(out.join('\n\n').trim()))
}

/**
 * Line-level collapse for long prose / numbered clauses that are not clean
 * `\n\n` blocks (glm-ocr single-newline dumps). Non-adjacent: keep first.
 * Adjacent: prefer longer/complete.
 */
export function collapseLongProseAndClauseLines(text: string): string {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  if (lines.length < 2) return text.trim()

  const out: string[] = []
  const seenProse: string[] = []
  const seenClauses: Array<{ marker: string; body: string; outIndex: number }> = []

  const lastNonEmptyOutIndex = (): number => {
    for (let index = out.length - 1; index >= 0; index -= 1) {
      if ((out[index] ?? '').trim()) return index
    }
    return -1
  }

  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) {
      out.push(line)
      continue
    }

    const clause = numberedClauseParts(trimmed)
    if (clause) {
      const prior = seenClauses.find((item) => {
        if (item.marker !== clause.marker) return false
        const shorter = Math.min(item.body.length, clause.body.length)
        const need = Math.max(
          40,
          Math.min(CLAUSE_PREFIX_CHARS, Math.floor(shorter * PREFIX_MATCH_RATIO)),
        )
        return sharedPrefixLength(item.body, clause.body) >= need
      })
      if (prior) {
        const adjacent = lastNonEmptyOutIndex() === prior.outIndex
        if (adjacent && clause.body.length > prior.body.length) {
          out[prior.outIndex] = line
          prior.body = clause.body
        }
        // Non-adjacent or shorter/equal: drop later.
        continue
      }
      seenClauses.push({ marker: clause.marker, body: clause.body, outIndex: out.length })
      out.push(line)
      continue
    }

    const norm = normalizeProseKey(trimmed)
    if (norm.length >= LONG_PROSE_MIN_CHARS) {
      const lastIndex = lastNonEmptyOutIndex()
      const lastNorm = lastIndex >= 0 ? normalizeProseKey(out[lastIndex] ?? '') : ''
      if (lastNorm.length >= LONG_PROSE_MIN_CHARS && isLongProsePrefixDuplicate(lastNorm, norm)) {
        if (norm.length > lastNorm.length) out[lastIndex] = line
        continue
      }
      if (seenProse.some((prev) => isLongProsePrefixDuplicate(prev, norm))) {
        continue
      }
      seenProse.push(norm)
    }

    out.push(line)
  }

  return out.join('\n').trim()
}

/** Normalize "POLICY NO.:" / "POLICY NO:" so glm-ocr variants still match. */
function normalizePolicyMetaLine(line: string): string {
  return normalizeOcrRegionLine(line).replace(/\bpolicy\s*no\.?\s*:/g, 'policy no:')
}

function lineRunKey(line: string): string {
  const trimmed = line.trim()
  if (!trimmed) return ''
  if (/^policy\s*no\.?\s*:/i.test(trimmed)) return normalizePolicyMetaLine(trimmed)
  return normalizeOcrRegionLine(trimmed)
}

/**
 * Catch duplicates glued with single newlines (common glm-ocr dump).
 * Allow 2-line runs when substantial (Policy No + opening clause); keep ≥3 for short noise.
 */
function collapseRepeatedLineRuns(text: string): string {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  if (lines.length < 6) return collapseReemittedPolicyMetaBlocks(text)
  const norm = lines.map(lineRunKey)
  const minRun = 2
  for (let run = Math.min(20, Math.floor(lines.length / 2)); run >= minRun; run -= 1) {
    for (let start = 0; start + run * 2 <= lines.length; start += 1) {
      const first = norm.slice(start, start + run)
      const nonEmpty = first.filter(Boolean)
      if (nonEmpty.length < run) continue
      const runChars = nonEmpty.join(' ').length
      // 2-line runs need real substance (policy meta + clause); short pairs are risky.
      if (run === 2 && runChars < DUPLICATE_BLOCK_MIN_CHARS) continue
      for (let later = start + run; later + run <= lines.length; later += 1) {
        const second = norm.slice(later, later + run)
        if (first.every((line, index) => line === second[index])) {
          return collapseRepeatedLineRuns(
            [...lines.slice(0, later), ...lines.slice(later + run)].join('\n').trim(),
          )
        }
      }
    }
  }
  return collapseReemittedPolicyMetaBlocks(text)
}

/**
 * glm-ocr often re-emits `POLICY NO` + a consideration/protection clause after mid-page
 * body, even when the clause text differs slightly from the opening paragraph.
 * Drop later Policy-No + following prose when that policy number already appeared.
 */
function collapseReemittedPolicyMetaBlocks(text: string): string {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  const seenPolicyKeys = new Set<string>()
  const out: string[] = []
  let index = 0
  while (index < lines.length) {
    const line = lines[index] ?? ''
    const trimmed = line.trim()
    if (/^policy\s*no\.?\s*:/i.test(trimmed)) {
      const key = normalizePolicyMetaLine(trimmed)
      if (seenPolicyKeys.has(key)) {
        index += 1
        // Drop the immediately following non-empty prose line (consideration clause).
        while (index < lines.length && !(lines[index] ?? '').trim()) index += 1
        if (index < lines.length) {
          const next = (lines[index] ?? '').trim()
          if (
            next &&
            !/^policy\s*no\.?\s*:/i.test(next) &&
            !/^[A-Z][A-Z0-9\s/&()'.,-]{8,}$/.test(next) &&
            next.length >= 40
          ) {
            index += 1
          }
        }
        continue
      }
      seenPolicyKeys.add(key)
    }
    out.push(line)
    index += 1
  }
  return out.join('\n').trim()
}

export function dedupeBodyAgainstRegions(body: string, header: string, footer: string): string {
  let next = collapseConsecutiveDuplicateBlocks(body)
  next = collapseRepeatedMultiLineBlocks(next)
  next = collapseLongProseAndClauseLines(next)
  if (header.trim()) next = stripMatchingBlock(next, header)
  if (footer.trim()) next = stripMatchingBlock(next, footer)
  return collapseLongProseAndClauseLines(
    collapseConsecutiveDuplicateBlocks(collapseRepeatedMultiLineBlocks(next)),
  )
}
