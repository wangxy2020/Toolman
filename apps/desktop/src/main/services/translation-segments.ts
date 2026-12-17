/** Soft target per model call — keep under typical 4k–8k output budgets. */
export const MAX_SEGMENT_CHARS = 1800
/** Hard ceiling for a single table/prose unit before row/sentence bisection. */
export const MAX_FORCE_SPLIT_CHARS = 3600

/**
 * Split source text into model-call segments.
 *
 * - Short texts (word lists, brief notes) stay in one request.
 * - Only blank-line paragraphs are split boundaries (not single newlines).
 * - Long paragraphs are further split by sentence / hard wrap.
 */
function extractLeadingTableUnit(text: string): { unit: string; rest: string } | null {
  // Only when the table is at the start — prose-before-table is handled by the caller.
  const leading = text.match(/^\s*/)![0]!.length
  const fromStart = text.slice(leading)
  const html = fromStart.match(/^<table\b[\s\S]*?<\/table>/i)
  if (html) {
    return {
      unit: html[0],
      rest: text.slice(leading + html[0].length).trim(),
    }
  }
  // Keep contiguous GFM pipe-table blocks intact.
  if (/^\s*\|.+\|\s*$/m.test(text)) {
    const lines = text.split('\n')
    const tableLines: string[] = []
    let i = 0
    while (i < lines.length && !lines[i]!.trim()) i += 1
    while (i < lines.length && !/^\s*\|.+\|\s*$/.test(lines[i]!)) i += 1
    if (i > 0 && lines.slice(0, i).some((line) => line.trim())) return null
    while (i < lines.length && (/^\s*\|.+\|\s*$/.test(lines[i]!) || /^\s*\|?\s*:?-+:?\s*\|/.test(lines[i]!))) {
      tableLines.push(lines[i]!)
      i += 1
    }
    if (tableLines.length >= 2) {
      return { unit: tableLines.join('\n'), rest: lines.slice(i).join('\n').trim() }
    }
  }
  return null
}

const PIPE_TABLE_LINE_RE = /^\s*\|.+\|\s*$/m

/** Offset of the next HTML or GFM pipe table, or -1 when the remainder is prose. */
function findNextTableOffset(text: string): number {
  const htmlAt = text.search(/<table\b/i)
  const pipeMatch = PIPE_TABLE_LINE_RE.exec(text)
  const pipeAt = pipeMatch?.index ?? -1
  if (htmlAt < 0) return pipeAt
  if (pipeAt < 0) return htmlAt
  return Math.min(htmlAt, pipeAt)
}

function splitProseSegments(normalized: string): string[] {
  const paragraphs = normalized
    .split(/\n\s*\n+/)
    .map((part) => part.trim())
    .filter(Boolean)

  if (paragraphs.length <= 1) {
    return splitLongParagraph(normalized, MAX_SEGMENT_CHARS)
  }

  const segments: string[] = []
  let current = ''

  for (const paragraph of paragraphs) {
    if (paragraph.length > MAX_SEGMENT_CHARS) {
      if (current) {
        segments.push(current)
        current = ''
      }
      segments.push(...splitLongParagraph(paragraph, MAX_SEGMENT_CHARS))
      continue
    }

    const next = current ? `${current}\n\n${paragraph}` : paragraph
    if (current && next.length > MAX_SEGMENT_CHARS) {
      segments.push(current)
      current = paragraph
    } else {
      current = next
    }
  }

  if (current) segments.push(current)
  return segments
}

export function splitTranslationSegments(text: string): string[] {
  const normalized = text.replace(/\r\n/g, '\n').trim()
  if (!normalized) return []

  // One request for short inputs — avoids N serial LLM calls for word lists.
  if (normalized.length <= MAX_SEGMENT_CHARS) {
    return [normalized]
  }

  // Prefer whole tables as units, but bisect oversized ones so output maxTokens
  // cannot truncate a single huge Contract Data grid mid-response.
  if (/<table\b/i.test(normalized) || PIPE_TABLE_LINE_RE.test(normalized)) {
    const segments: string[] = []
    let rest = normalized
    while (rest) {
      const tableUnit = extractLeadingTableUnit(rest)
      if (tableUnit) {
        segments.push(...splitOversizedTableUnit(tableUnit.unit))
        rest = tableUnit.rest
        continue
      }
      // Peel leading prose, then continue at the HTML or pipe table.
      const nextTableAt = findNextTableOffset(rest)
      if (nextTableAt <= 0) {
        segments.push(...splitProseSegments(rest))
        break
      }
      const prose = rest.slice(0, nextTableAt).trim()
      if (prose) segments.push(...splitTranslationSegments(prose))
      const nextRest = rest.slice(nextTableAt).trim()
      if (!nextRest || nextRest.length >= rest.length) {
        segments.push(...splitProseSegments(rest))
        break
      }
      rest = nextRest
    }
    return segments.filter(Boolean)
  }

  return splitProseSegments(normalized)
}

export function splitLongParagraph(paragraph: string, maxChars: number): string[] {
  if (paragraph.length <= maxChars) return [paragraph]

  const pieces: string[] = []
  const sentences = paragraph.split(/(?<=[.!?。！？…])\s+/)
  let current = ''

  for (const sentence of sentences) {
    const next = current ? `${current} ${sentence}` : sentence
    if (current && next.length > maxChars) {
      pieces.push(current)
      current = sentence
    } else {
      current = next
    }
  }

  if (current) pieces.push(current)

  return pieces.flatMap((piece) => {
    if (piece.length <= maxChars) return [piece]
    const chunks: string[] = []
    for (let i = 0; i < piece.length; i += maxChars) {
      chunks.push(piece.slice(i, i + maxChars))
    }
    return chunks
  })
}

/** Split a too-large HTML/GFM table by row groups while keeping header rows. */
export function splitOversizedTableUnit(unit: string): string[] {
  const trimmed = unit.trim()
  if (trimmed.length <= MAX_FORCE_SPLIT_CHARS) return [trimmed]

  if (/^<table\b/i.test(trimmed)) {
    const open = trimmed.match(/^<table\b[^>]*>/i)?.[0] ?? '<table>'
    const close = '</table>'
    const inner = trimmed.slice(open.length).replace(/<\/table>\s*$/i, '')
    const rows = inner.match(/<tr\b[\s\S]*?<\/tr>/gi) ?? []
    if (rows.length < 4) {
      return splitLongParagraph(trimmed, MAX_SEGMENT_CHARS)
    }
    const headerRows = rows.slice(0, Math.min(2, rows.length))
    const bodyRows = rows.slice(headerRows.length)
    const chunks: string[] = []
    let batch: string[] = []
    let batchLen = open.length + close.length + headerRows.join('').length

    const flush = () => {
      if (batch.length === 0) return
      chunks.push(`${open}${headerRows.join('')}${batch.join('')}${close}`)
      batch = []
      batchLen = open.length + close.length + headerRows.join('').length
    }

    for (const row of bodyRows) {
      if (batch.length > 0 && batchLen + row.length > MAX_SEGMENT_CHARS) flush()
      batch.push(row)
      batchLen += row.length
    }
    flush()
    return chunks.length > 0 ? chunks : [trimmed]
  }

  // GFM pipe tables — keep header + separator, chunk body rows.
  const lines = trimmed.split('\n')
  const header = lines.slice(0, 2)
  const body = lines.slice(2)
  if (header.length < 2 || body.length < 2) {
    return splitLongParagraph(trimmed, MAX_SEGMENT_CHARS)
  }
  const chunks: string[] = []
  let batch: string[] = []
  let batchLen = header.join('\n').length
  const flush = () => {
    if (batch.length === 0) return
    chunks.push([...header, ...batch].join('\n'))
    batch = []
    batchLen = header.join('\n').length
  }
  for (const line of body) {
    if (batch.length > 0 && batchLen + line.length + 1 > MAX_SEGMENT_CHARS) flush()
    batch.push(line)
    batchLen += line.length + 1
  }
  flush()
  return chunks.length > 0 ? chunks : [trimmed]
}

/** Force-split any leftover oversized unit when a model call still hits length. */
export function forceSplitTranslationSegment(text: string): string[] {
  const trimmed = text.trim()
  if (!trimmed) return []
  if (trimmed.length <= MAX_SEGMENT_CHARS) return [trimmed]
  if (/<table\b/i.test(trimmed) || /^\s*\|.+\|\s*$/m.test(trimmed)) {
    const parts = splitOversizedTableUnit(trimmed)
    if (parts.length > 1) return parts
  }
  return splitLongParagraph(trimmed, Math.max(600, Math.ceil(trimmed.length / 2)))
}
