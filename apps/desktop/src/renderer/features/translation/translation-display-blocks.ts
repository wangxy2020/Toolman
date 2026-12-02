import {
  looksLikeContactLine,
  looksLikeTranslationSectionHeading,
  splitTranslationDisplayParagraphs,
} from './translation-paragraphs'
import { looksLikeMoneyCell, reconstructTranslationTable } from './translation-display-table'

export type TranslationDisplayBlock =
  | { type: 'paragraph'; text: string }
  | { type: 'heading'; text: string }
  | { type: 'meta'; text: string }
  | { type: 'table'; headers: string[]; rows: string[][] }

function isShortMetaLine(line: string): boolean {
  const trimmed = line.trim()
  return looksLikeContactLine(trimmed) && Array.from(trimmed).length <= 88
}

const FIELD_LABEL_RE =
  /^(?:PROJECT|EMPLOYER|CONTRACTOR|CONTRACT|CLIENT|OWNER|DATE|REF|SUBJECT|TITLE|项目|雇主|承包商|合同|日期|编号|事由|主题)[:：]/i
const TITLE_PAGE_RE =
  /^(?:FORM\s+OF\s+AGREEMENT|CONTRACT\s+AGREEMENT|EPC\s*\/?\s*TURNKEY|协议|合同|工程承包合同)\b/i

function looksLikeFieldLabelLine(line: string): boolean {
  const trimmed = line.trim()
  if (!trimmed || trimmed.length > 64) return false
  return FIELD_LABEL_RE.test(trimmed) || /^[A-Z][A-Z0-9 /&-]{1,24}:\s+\S/.test(trimmed)
}

function looksLikeTitlePageLine(line: string): boolean {
  const trimmed = line.trim()
  if (!trimmed || /[。！？.!?]$/.test(trimmed)) return false
  const len = Array.from(trimmed).length
  if (len < 3 || len > 56) return false
  if (TITLE_PAGE_RE.test(trimmed)) return true
  if (/^[A-Z0-9][A-Z0-9\s/&.,'()-]{2,55}$/.test(trimmed) && len <= 48) return true
  return false
}

function normalizeHeadingText(text: string): string {
  return text.trim().replace(/^#{1,6}\s+/, '').trim()
}

function classifyParagraph(text: string): Exclude<TranslationDisplayBlock, { type: 'table' }> {
  const trimmed = text.trim()
  if (looksLikeTranslationSectionHeading(trimmed) || looksLikeTitlePageLine(trimmed)) {
    return { type: 'heading', text: normalizeHeadingText(trimmed) }
  }
  if (looksLikeFieldLabelLine(trimmed)) return { type: 'meta', text: trimmed }
  const lines = trimmed.split('\n').filter((line) => line.trim())
  if (lines.length > 0 && lines.every((line) => isShortMetaLine(line) || looksLikeFieldLabelLine(line))) {
    return { type: 'meta', text: trimmed }
  }
  if (isShortMetaLine(trimmed)) return { type: 'meta', text: trimmed }
  return { type: 'paragraph', text: trimmed }
}

function blocksFromProse(text: string): TranslationDisplayBlock[] {
  const blocks: TranslationDisplayBlock[] = []
  for (const part of splitTranslationDisplayParagraphs(text)) {
    if (!part.trim()) continue
    const lines = part.split('\n')
    let buffer: string[] = []
    const flush = () => {
      const joined = buffer.join('\n').trim()
      if (joined) blocks.push(classifyParagraph(joined))
      buffer = []
    }
    for (const line of lines) {
      if (looksLikeTranslationSectionHeading(line) && !line.includes('|')) {
        flush()
        blocks.push({ type: 'heading', text: normalizeHeadingText(line) })
        continue
      }
      buffer.push(line)
    }
    flush()
  }
  return blocks
}

/** Turn translated/parsed plain text into letter-like blocks (paragraphs, headings, tables). */
export function buildTranslationDisplayBlocks(text: string): TranslationDisplayBlock[] {
  const trimmed = text.trim()
  if (!trimmed) return []

  const table = reconstructTranslationTable(trimmed)
  if (table) {
    const outro = table.outro.trim()
    return [
      ...blocksFromProse(table.intro),
      { type: 'table', headers: table.headers, rows: table.rows },
      // Schedule pages often pack several grids into one pipe dump — rebuild each.
      ...(outro && outro !== trimmed ? buildTranslationDisplayBlocks(outro) : blocksFromProse(outro)),
    ]
  }

  return blocksFromProse(trimmed)
}

export function isNumericDisplayCell(cell: string): boolean {
  return looksLikeMoneyCell(cell)
}

export function isTotalDisplayRow(row: string[]): boolean {
  return /合计|总计|Total/i.test(row[0] ?? '')
}

function averageCellLength(cells: string[]): number {
  if (cells.length === 0) return 0
  return cells.reduce((sum, cell) => sum + Array.from(cell.trim()).length, 0) / cells.length
}

function looksLikeShortLimitCell(cell: string): boolean {
  const text = cell.trim()
  if (!text) return true
  if (looksLikeMoneyCell(text)) return true
  if (/^\d{1,3}(?:,\d{3})+/.test(text)) return true
  if (/^(Included|不承保|包括|Not\s+Insured|索赔的\d+%|\d+%\s*of\s+claim)/i.test(text)) {
    return true
  }
  return Array.from(text).length <= 36
}

/** Long description + short limit/status (Extensions / Sub-limits). */
export function looksLikeDescLimitTable(headers: string[], rows: string[][]): boolean {
  if (headers.length !== 2 || rows.length < 2) return false
  const col1 = rows.map((row) => row[0] ?? '')
  const col2 = rows.map((row) => row[1] ?? '')
  const shortLimits = col2.filter((cell) => looksLikeShortLimitCell(cell)).length
  if (shortLimits >= Math.ceil(rows.length * 0.45)) return true
  return averageCellLength(col1) >= averageCellLength(col2) * 1.2
}

/** Risk / limit / deductible style grids. */
export function looksLikeScheduleThreeColTable(headers: string[], rows: string[][]): boolean {
  if (headers.length !== 3 || rows.length < 1) return false
  const joined = `${headers.join(' ')} ${rows.map((row) => row.join(' ')).join(' ')}`
  if (/风险|限额|自付|免赔|Risk|Limit|Deductible|Excess|Insured/i.test(joined)) return true
  const col2 = rows.map((row) => row[1] ?? '')
  const col3 = rows.map((row) => row[2] ?? '')
  const moneyish =
    [...col2, ...col3].filter((cell) => looksLikeShortLimitCell(cell)).length
  return moneyish >= Math.max(2, rows.length)
}

/** Extra layout class so column % match content (desc vs limit, not label vs prose). */
export function resolveTranslationTableLayoutClass(
  headers: string[],
  rows: string[][],
): string {
  if (looksLikeDescLimitTable(headers, rows)) return 'tm-translation-doc-table--desc-limit'
  if (looksLikeScheduleThreeColTable(headers, rows)) return 'tm-translation-doc-table--schedule-3'
  return ''
}
