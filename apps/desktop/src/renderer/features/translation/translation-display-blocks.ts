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
import {
  looksLikeMoneyCell,
  reconstructTranslationTable,
  unjamGfmTableLines,
} from './translation-display-table'
import { resolveDisplayPageRegions } from './translation-display-page-regions'
import { LETTER_META_ROW_SEP } from './latin-word-spacing'
import {
  parseClauseDocument,
  type ParseClauseDocumentOptions,
  type TranslationClauseRow,
} from './translation-display-clauses'

type TranslationHeadingLevel = 1 | 2 | 3

type TranslationMetaEmphasis = 're' | 'subject' | 'default'

type TranslationDisplayBlock =
  | { type: 'paragraph'; text: string }
  | { type: 'heading'; text: string; level: TranslationHeadingLevel }
  | { type: 'meta'; text: string; emphasis?: TranslationMetaEmphasis }
  | { type: 'meta-row'; left: string; right: string }
  | { type: 'list'; ordered: boolean; items: string[] }
  | { type: 'footnote'; text: string }
  | { type: 'page-header'; text: string }
  | { type: 'page-footer'; text: string }
  | { type: 'table'; headers: string[]; rows: string[][] }
  | { type: 'clauses'; rows: TranslationClauseRow[] }

function resolveLetterMetaEmphasis(line: string): TranslationMetaEmphasis {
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
function looksLikeObligationLeadIn(line: string): boolean {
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
function looksLikeTitlePageLine(line: string): boolean {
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

const LIST_ALPHA = 'abcdefghijklmnopqrstuvwxyz'

/**
 * Depths for a whole list. `(c)` after `(b)` and `(i)` after `(h)` are letters,
 * not roman numerals — single-item depth alone cannot tell them apart.
 */
export function resolveTranslationListDepths(
  items: string[],
  options?: { nestArabicUnderSection?: boolean },
): (0 | 1 | 2 | 3)[] {
  let prevLetter: string | null = null
  return items.map((item) => {
    const letter = /^(?:[-*+•]\s+)?[（(]?\s*([a-z])\s*[）).]/i.exec(item.trim())?.[1]?.toLowerCase()
    if (letter && prevLetter && LIST_ALPHA.indexOf(letter) === LIST_ALPHA.indexOf(prevLetter) + 1) {
      prevLetter = letter
      return 1
    }
    const depth = resolveTranslationListItemDepth(item, options)
    prevLetter = depth === 1 ? (letter ?? prevLetter) : null
    return depth
  })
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

function buildBodyDisplayBlocks(
  text: string,
  clauseOptions?: ParseClauseDocumentOptions,
): TranslationDisplayBlock[] {
  const trimmed = text.trim()
  if (!trimmed) return []

  const clauses = parseClauseDocument(unjamGfmTableLines(trimmed).join('\n'), clauseOptions)
  if (clauses) {
    return [...blocksFromProse(clauses.intro), { type: 'clauses', rows: clauses.rows }]
  }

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
export function buildTranslationDisplayBlocks(
  text: string,
  clauseOptions?: ParseClauseDocumentOptions,
): TranslationDisplayBlock[] {
  const trimmed = text.trim()
  if (!trimmed) return []

  const regions = resolveDisplayPageRegions(trimmed)
  if (regions.header || regions.footer) {
    return [
      ...(regions.header ? [{ type: 'page-header' as const, text: regions.header }] : []),
      ...buildBodyDisplayBlocks(regions.body, clauseOptions),
      ...(regions.footer ? [{ type: 'page-footer' as const, text: regions.footer }] : []),
    ]
  }

  return buildBodyDisplayBlocks(trimmed, clauseOptions)
}

export function isNumericDisplayCell(cell: string): boolean {
  return looksLikeMoneyCell(cell)
}

export function isTotalDisplayRow(row: string[]): boolean {
  return /合计|总计|Total/i.test(row[0] ?? '')
}

/** Visual width: CJK / full-width glyphs take two Latin columns. */
function displayWidth(text: string): number {
  let width = 0
  for (const ch of text) width += /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60]/.test(ch) ? 2 : 1
  return width
}

function longestUnbreakable(text: string): number {
  // CJK breaks anywhere; Latin words / amounts do not.
  return Math.max(0, ...text.split(/[\s\u3400-\u9fff]+/).map((word) => word.length))
}

/** Latin columns that fit one line of a page-width table at page 字号. */
const TABLE_LINE_WIDTH = 96

/**
 * Column widths (%) derived from cell content: short columns (numbers,
 * amounts, labels) fit their text, long-text columns share the remaining width.
 */
export function resolveTranslationTableColumnWidths(headers: string[], rows: string[][]): number[] {
  const colCount = Math.max(headers.length, ...rows.map((row) => row.length))
  if (colCount < 2) return []
  // Header labels wrap; only their longest word constrains the column.
  const bodyRows = rows.length > 0 ? rows : [headers]
  const stats = Array.from({ length: colCount }, (_, index) => {
    const cells = bodyRows.map((row) => (row[index] ?? '').trim()).filter(Boolean)
    const widths = cells.map(displayWidth)
    const max = Math.max(1, ...widths)
    const avg = widths.length > 0 ? widths.reduce((sum, w) => sum + w, 0) / widths.length : 1
    const header = (headers[index] ?? '').trim()
    const minWord = Math.max(1, longestUnbreakable(header), ...cells.map(longestUnbreakable))
    return { max, avg, minWord }
  })
  const natural = stats.reduce((sum, stat) => sum + stat.max, 0)
  let raw: number[]
  if (natural <= TABLE_LINE_WIDTH) {
    raw = stats.map((stat) => stat.max + 2)
  } else {
    const compactCap = TABLE_LINE_WIDTH * 0.22
    const compact = stats.map((stat) => stat.max <= compactCap)
    const compactSum = stats.reduce((sum, stat, i) => sum + (compact[i] ? stat.max + 2 : 0), 0)
    const flexSpace = Math.max(TABLE_LINE_WIDTH - compactSum, TABLE_LINE_WIDTH * 0.4)
    const flexWeights = stats.map((stat, i) => (compact[i] ? 0 : stat.avg + stat.max * 0.25))
    const flexTotal = flexWeights.reduce((sum, w) => sum + w, 0) || 1
    raw = stats.map((stat, i) =>
      compact[i] ? stat.max + 2 : Math.max((flexWeights[i]! / flexTotal) * flexSpace, stat.minWord + 2),
    )
  }
  const floor = stats.map((stat) => Math.min(stat.minWord + 2, TABLE_LINE_WIDTH * 0.3))
  raw = raw.map((w, i) => Math.max(w, floor[i]!, 4))
  const total = raw.reduce((sum, w) => sum + w, 0)
  return raw.map((w) => Math.round((w / total) * 1000) / 10)
}

/** Header row is shown as `<th>` only when it reads like column labels. */
export function translationTableHeaderIsLabelRow(headers: string[]): boolean {
  const cells = headers.map((cell) => cell.trim())
  if (!cells.some(Boolean)) return false
  return cells.every(
    (cell) =>
      !cell ||
      (displayWidth(cell) <= 40 &&
        !looksLikeMoneyCell(cell) &&
        !/^\d+(?:\.\d+)+$/.test(cell) &&
        !/[。；;]$/.test(cell)),
  )
}
