import {
  lineLooksLetterGreetingOrClosing,
  lineLooksLetterSalutationOrSubject,
} from '@toolman/shared'
import {
  isOrderedTranslationListItem,
  looksLikeContactLine,
  looksLikeInsuranceFieldLabel,
  looksLikeTranslationFootnote,
  looksLikeTranslationListItem,
  looksLikeTranslationSectionHeading,
  normalizeTranslationSectionHeadingLine,
  splitTranslationDisplayParagraphs,
} from './translation-paragraphs'
import { looksLikeMoneyCell, reconstructTranslationTable } from './translation-display-table'
import { resolveDisplayPageRegions } from './translation-display-page-regions'
import { LETTER_META_ROW_SEP } from './latin-word-spacing'

export type TranslationHeadingLevel = 1 | 2 | 3

export type TranslationMetaEmphasis = 're' | 'subject' | 'default'

export type TranslationDisplayBlock =
  | { type: 'paragraph'; text: string }
  | { type: 'heading'; text: string; level: TranslationHeadingLevel }
  | { type: 'meta'; text: string; emphasis?: TranslationMetaEmphasis }
  | { type: 'meta-row'; left: string; right: string }
  | { type: 'list'; ordered: boolean; items: string[] }
  | { type: 'footnote'; text: string }
  | { type: 'page-header'; text: string }
  | { type: 'page-footer'; text: string }
  | { type: 'table'; headers: string[]; rows: string[][] }

export function resolveLetterMetaEmphasis(line: string): TranslationMetaEmphasis {
  const trimmed = line.trim()
  if (/^(?:re)\s*[:：]/i.test(trimmed)) return 're'
  if (/^(?:subject|事由|主题)\s*[:：]/i.test(trimmed)) return 'subject'
  return 'default'
}

function isShortMetaLine(line: string): boolean {
  const trimmed = line.trim()
  return looksLikeContactLine(trimmed) && Array.from(trimmed).length <= 88
}

const FIELD_LABEL_RE =
  /^(?:PROJECT|EMPLOYER|CONTRACTOR|CONTRACT|CLIENT|OWNER|DATE|REF|SUBJECT|TITLE|POLICY\s*NO\.?|INSURED(?:\s+NAME)?|项目|雇主|承包商|合同|日期|编号|事由|主题)[:：]/i
const TITLE_PAGE_RE =
  /^(?:FORM\s+OF\s+AGREEMENT|CONTRACT\s+AGREEMENT|EPC\s*\/?\s*TURNKEY|协议|合同|工程承包合同)\b/i
const TITLE_PAGE_PROSE_REJECT_RE =
  /\b(?:SHALL|WILL|MUST|MAY|LIABLE|AGREE|AGREES|WHEREAS|CONSIDERATION|PROVIDED|HEREINAFTER|CORPORATION\s+SHALL)\b/i

/** Clause lead-ins that introduce exceptions lists — never headings. */
export function looksLikeObligationLeadIn(line: string): boolean {
  const trimmed = line.trim()
  if (!trimmed) return false
  if (/shall not be liable/i.test(trimmed)) return true
  if (/^The Corporation\b/i.test(trimmed) && /[:：]\s*$/.test(trimmed)) return true
  if (TITLE_PAGE_PROSE_REJECT_RE.test(trimmed) && /[:：]\s*$/.test(trimmed)) return true
  return false
}

function looksLikeFieldLabelLine(line: string): boolean {
  const trimmed = line.trim()
  if (!trimmed || trimmed.length > 96) return false
  if (looksLikeInsuranceFieldLabel(trimmed)) return true
  return FIELD_LABEL_RE.test(trimmed) || /^[A-Z][A-Z0-9 /&-]{1,28}\s*:\s+\S/.test(trimmed)
}

/**
 * True cover / form titles only. Arbitrary ALL-CAPS lines stay paragraphs —
 * centering and weight follow PDF geometry when layoutBlocks exist.
 */
export function looksLikeTitlePageLine(line: string): boolean {
  const trimmed = line.trim()
  if (!trimmed || /[。！？.!?]$/.test(trimmed)) return false
  if (looksLikeInsuranceFieldLabel(trimmed)) return false
  if (looksLikeObligationLeadIn(trimmed) || TITLE_PAGE_PROSE_REJECT_RE.test(trimmed)) return false
  if (/^(?:dear|yours|re|subject|尊敬的|事由|主题)\b/i.test(trimmed)) return false
  // Colon lead-ins ("… to pay for:") are clause openers, not titles.
  if (/[:：]\s*$/.test(trimmed) && !/\b(?:POLICY|AGREEMENT|SCHEDULE|FORM)\b/i.test(trimmed)) {
    return false
  }
  const len = Array.from(trimmed).length
  if (len < 3 || len > 56) return false
  if (TITLE_PAGE_RE.test(trimmed)) return true
  // Product / instrument banners ending in a known title noun.
  if (/\b(?:INSURANCE\s+POLICY|POLICY|AGREEMENT|SCHEDULE|FORM)\s*$/i.test(trimmed)) {
    const words = trimmed.split(/\s+/).filter(Boolean)
    return words.length <= 6
  }
  return false
}

/** Outline depth for indent: 0 = top, 1 = nested decimal/letter, 2 = roman, 3 = deeper. */
export function resolveTranslationListItemDepth(
  item: string,
  options?: { nestArabicUnderSection?: boolean },
): 0 | 1 | 2 | 3 {
  const trimmed = item.trim().replace(/^[-*+•]\s+/, '')
  if (/^\d{1,2}(?:\.\d{1,2}){2,4}\.?\s+/.test(trimmed)) return 3
  if (/^\d{1,2}(?:\.\d{1,2})\.?\s+/.test(trimmed)) return 1
  if (/^[（(]\s*(?:[ivxlc]{1,6})\s*[）)]/i.test(trimmed)) return 2
  if (/^(?:xiv|xv|xiii|xii|viii|vii|iii|ii|iv|ix|vi|xi|x|v|i)[.)]\s+/i.test(trimmed)) return 2
  if (/^(?:xiv|xv|xiii|xii|viii|vii|iii|ii|iv|ix|vi|xi|x|v|i)\s+[A-Z(]/i.test(trimmed)) return 2
  // Top-level roman clauses on NIC pages (i)/ii)/iii) — indent like nested body.
  if (/^[（(]?[ivxlc]{1,6}[）)]?\s+\S/i.test(trimmed) && !/^\d/.test(trimmed)) return 1
  if (/^[（(]\s*(?:[a-zA-Z]|\d{1,2})\s*[）)]/.test(trimmed)) return 1
  if (/^[a-zA-Z]\)\s+/.test(trimmed) || /^[a-z]\.\s+[A-Z(]/.test(trimmed)) return 1
  // "1. Rigging Charges…" under "2. Calculation…" — nested body, not a new section.
  if (
    options?.nestArabicUnderSection &&
    /^\d{1,2}[.、．)]\s+\S/.test(trimmed) &&
    !looksLikeTranslationSectionHeading(trimmed)
  ) {
    return 1
  }
  if (/^\d{1,2}[.、．)]\s+/.test(trimmed)) return 0
  return 0
}

/** True when a recent numbered section heading should nest following arabic list items. */
export function listItemsNestUnderNumberedSection(
  blocks: TranslationDisplayBlock[],
  listIndex: number,
): boolean {
  for (let i = listIndex - 1; i >= 0; i -= 1) {
    const block = blocks[i]
    if (!block) continue
    if (block.type === 'heading') {
      return /^\d{1,2}[.、．]/.test(block.text.trim())
    }
    if (block.type === 'paragraph' || block.type === 'meta' || block.type === 'meta-row') continue
    return false
  }
  return false
}

function normalizeHeadingText(text: string): string {
  return normalizeTranslationSectionHeadingLine(text)
}

function atxHeadingLevel(text: string): TranslationHeadingLevel | null {
  const match = /^(#{1,6})\s+/.exec(text.trim())
  if (!match) return null
  const marks = match[1]!.length
  if (marks <= 1) return 1
  if (marks === 2) return 2
  return 3
}

function resolveHeadingLevel(text: string): TranslationHeadingLevel {
  const atx = atxHeadingLevel(text)
  if (atx) return atx
  const trimmed = normalizeHeadingText(text)
  if (looksLikeTitlePageLine(trimmed) || TITLE_PAGE_RE.test(trimmed)) return 1
  if (/^\d{1,2}(?:\.\d{1,2}){1,4}\.?\s+\S/.test(trimmed)) return 3
  if (looksLikeTranslationSectionHeading(trimmed)) return 2
  return 2
}

function classifyParagraph(
  text: string,
): Exclude<TranslationDisplayBlock, { type: 'table' | 'list' | 'page-header' | 'page-footer' }> {
  const trimmed = text.trim()
  if (trimmed.includes(LETTER_META_ROW_SEP)) {
    const [left, right] = trimmed.split(LETTER_META_ROW_SEP)
    if (left?.trim() && right?.trim()) {
      return { type: 'meta-row', left: left.trim(), right: right.trim() }
    }
  }
  if (looksLikeTranslationFootnote(trimmed)) {
    return { type: 'footnote', text: trimmed }
  }
  if (looksLikeObligationLeadIn(trimmed)) return { type: 'paragraph', text: trimmed }
  // Dear / Yours faithfully stay body paragraphs — only Re/Subject/Attn are muted meta.
  if (
    (lineLooksLetterSalutationOrSubject(trimmed) && !lineLooksLetterGreetingOrClosing(trimmed)) ||
    looksLikeFieldLabelLine(trimmed)
  ) {
    return {
      type: 'meta',
      text: trimmed,
      emphasis: resolveLetterMetaEmphasis(trimmed),
    }
  }
  if (looksLikeTranslationSectionHeading(trimmed) || looksLikeTitlePageLine(trimmed) || atxHeadingLevel(trimmed)) {
    return {
      type: 'heading',
      text: normalizeHeadingText(trimmed),
      level: resolveHeadingLevel(trimmed),
    }
  }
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
    let listBuffer: string[] = []
    let listOrdered = false

    const flushProse = () => {
      const joined = buffer.join('\n').trim()
      if (joined) blocks.push(classifyParagraph(joined))
      buffer = []
    }
    const flushList = () => {
      if (listBuffer.length === 0) return
      blocks.push({
        type: 'list',
        ordered: listOrdered,
        // Keep source markers (a) / 1.1 / i.) so numbering matches the PDF.
        items: [...listBuffer],
      })
      listBuffer = []
    }

    for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
      const line = lines[lineIndex] ?? ''
      const trimmed = line.trim()
      if (!trimmed) {
        flushList()
        flushProse()
        continue
      }
      if (looksLikeTranslationFootnote(trimmed) && !trimmed.includes('|')) {
        flushList()
        flushProse()
        blocks.push({ type: 'footnote', text: trimmed })
        continue
      }
      if (looksLikeTranslationListItem(trimmed) && !trimmed.includes('|')) {
        flushProse()
        const ordered = isOrderedTranslationListItem(trimmed)
        if (listBuffer.length > 0 && ordered !== listOrdered) flushList()
        listOrdered = ordered
        // Marker-only `(i)` / `ii.` — attach the following body line when present.
        const markerOnly =
          /^(?:\d{1,2}(?:\.\d{1,2}){0,4}\.?|[（(]\s*(?:\d{1,2}|[a-zA-Z]|[ivxlc]{1,6})\s*[）)]|[ivxlc]{1,6}[.)]|[a-z][.)])$/i.test(
            trimmed,
          )
        if (markerOnly && lineIndex + 1 < lines.length) {
          const next = (lines[lineIndex + 1] ?? '').trim()
          if (
            next &&
            !looksLikeTranslationListItem(next) &&
            !looksLikeTranslationSectionHeading(next) &&
            !looksLikeTitlePageLine(next)
          ) {
            listBuffer.push(`${trimmed} ${next}`)
            lineIndex += 1
            continue
          }
        }
        listBuffer.push(trimmed)
        continue
      }
      if (looksLikeObligationLeadIn(trimmed) && !trimmed.includes('|')) {
        flushList()
        flushProse()
        buffer.push(line)
        continue
      }
      if (trimmed.includes(LETTER_META_ROW_SEP) && !trimmed.includes('|')) {
        flushList()
        flushProse()
        const [left, right] = trimmed.split(LETTER_META_ROW_SEP)
        if (left?.trim() && right?.trim()) {
          blocks.push({ type: 'meta-row', left: left.trim(), right: right.trim() })
          continue
        }
      }
      if (
        ((lineLooksLetterSalutationOrSubject(trimmed) &&
          !lineLooksLetterGreetingOrClosing(trimmed)) ||
          looksLikeFieldLabelLine(trimmed)) &&
        !trimmed.includes('|')
      ) {
        flushList()
        flushProse()
        blocks.push({
          type: 'meta',
          text: trimmed,
          emphasis: resolveLetterMetaEmphasis(trimmed),
        })
        continue
      }
      if (
        (looksLikeTranslationSectionHeading(trimmed) || atxHeadingLevel(trimmed) || looksLikeTitlePageLine(trimmed)) &&
        !trimmed.includes('|')
      ) {
        flushList()
        flushProse()
        blocks.push({
          type: 'heading',
          text: normalizeHeadingText(trimmed),
          level: resolveHeadingLevel(trimmed),
        })
        continue
      }
      flushList()
      buffer.push(line)
    }
    flushList()
    flushProse()
  }
  return coalesceAdjacentLists(blocks)
}

/** Outline split puts each marker on its own paragraph — merge consecutive lists. */
function coalesceAdjacentLists(blocks: TranslationDisplayBlock[]): TranslationDisplayBlock[] {
  const merged: TranslationDisplayBlock[] = []
  for (const block of blocks) {
    const prev = merged[merged.length - 1]
    if (
      block.type === 'list' &&
      prev?.type === 'list' &&
      prev.ordered === block.ordered
    ) {
      prev.items.push(...block.items)
      continue
    }
    merged.push(block)
  }
  return merged
}

function buildBodyDisplayBlocks(text: string): TranslationDisplayBlock[] {
  const trimmed = text.trim()
  if (!trimmed) return []

  const table = reconstructTranslationTable(trimmed)
  if (table) {
    const outro = table.outro.trim()
    return [
      ...blocksFromProse(table.intro),
      { type: 'table', headers: table.headers, rows: table.rows },
      // Schedule pages often pack several grids into one pipe dump — rebuild each.
      ...(outro && outro !== trimmed ? buildBodyDisplayBlocks(outro) : blocksFromProse(outro)),
    ]
  }

  return blocksFromProse(trimmed)
}

/** Turn translated/parsed plain text into letter-like blocks (paragraphs, headings, tables). */
export function buildTranslationDisplayBlocks(text: string): TranslationDisplayBlock[] {
  const trimmed = text.trim()
  if (!trimmed) return []

  const regions = resolveDisplayPageRegions(trimmed)
  if (regions.header || regions.footer) {
    return [
      ...(regions.header ? [{ type: 'page-header' as const, text: regions.header }] : []),
      ...buildBodyDisplayBlocks(regions.body),
      ...(regions.footer ? [{ type: 'page-footer' as const, text: regions.footer }] : []),
    ]
  }

  return buildBodyDisplayBlocks(trimmed)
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
    [...col2, ...col3].filter((cell) => looksLikeMoneyCell(cell) || looksLikeShortLimitCell(cell)).length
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
