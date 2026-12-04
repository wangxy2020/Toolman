/**
 * Display-only repair for Latin words smashed without spaces
 * (OCR / already-joined layers): "ClaimForVehicleDetention" → spaced Title Case.
 * Does not touch CJK or ALL-CAPS acronyms like "TBEA"/"PDF".
 */
export function repairSmashedLatinWords(text: string): string {
  if (!text) return text
  return text
    .replace(/([a-z0-9])([A-Z][a-z])/g, '$1 $2')
    .replace(/([a-zA-Z])(\d)/g, '$1 $2')
    .replace(/(\d)([A-Z][a-z])/g, '$1 $2')
}

/** True when a line looks like a letter Ref / Our Ref meta row. */
export function looksLikeLetterRefLine(line: string): boolean {
  const trimmed = line.trim()
  if (!trimmed) return false
  return /^(?:ref|reference|our\s+ref|your\s+ref|tbea'?s?\s+ref)\b/i.test(trimmed)
}

/** True when a line is primarily a date (standalone or Date: …). */
export function looksLikeLetterDateLine(line: string): boolean {
  const trimmed = line.trim()
  if (!trimmed || trimmed.length > 64) return false
  if (/^(?:date|dated)\s*[:：]/i.test(trimmed)) return true
  return (
    /(?:\d{1,2}(?:st|nd|rd|th)?\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?,?\s*\d{2,4})/i.test(
      trimmed,
    ) || /^\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}$/.test(trimmed)
  )
}

/**
 * Pair consecutive Ref + Date lines into one display row marker.
 * Uses a private separator consumed by the display-block builder.
 */
export const LETTER_META_ROW_SEP = '\u001e'

export function zipLetterRefDateRows(text: string): string {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  const out: string[] = []
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    const next = lines[index + 1] ?? ''
    if (looksLikeLetterRefLine(line) && looksLikeLetterDateLine(next)) {
      out.push(`${line.trim()}${LETTER_META_ROW_SEP}${next.trim()}`)
      index += 1
      continue
    }
    if (looksLikeLetterDateLine(line) && looksLikeLetterRefLine(next)) {
      out.push(`${next.trim()}${LETTER_META_ROW_SEP}${line.trim()}`)
      index += 1
      continue
    }
    out.push(line)
  }
  return out.join('\n')
}
