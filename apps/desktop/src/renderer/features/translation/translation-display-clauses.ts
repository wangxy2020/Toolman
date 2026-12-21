/**
 * Contract-style clause pages (FIDIC GCC, policy wordings) arrive in several
 * shapes for the same structure: 2/3/4-column pipe grids, or numbered prose
 * lines. They are normalized here into one row model — section heading,
 * clause number, body lines — so every page renders with the same layout.
 */

export interface TranslationClauseRow {
  /** Full-width part / chapter title between clauses (`# 战争排除条款`). */
  title?: string
  /** Section number + title, e.g. `1.8 转让`. */
  heading?: string
  /** Sub-clause number, e.g. `1.8.1`. */
  number?: string
  /** Paragraph / list-item lines of the clause body. */
  body: string[]
}

export interface TranslationClauseDocument {
  intro: string
  rows: TranslationClauseRow[]
}

type ClauseToken = { kind: 'num'; value: string } | { kind: 'text'; value: string }

interface ClauseDraft {
  title?: string
  heading?: string
  number?: string
  body?: string
  /** Pipe row whose cells do not read as heading / number / body (data grids). */
  foreign?: boolean
}

const NUM_SRC = String.raw`\d{1,2}(?:\.\d{1,2}){1,3}`
const NUM_ONLY_RE = new RegExp(String.raw`^(${NUM_SRC})\.?$`)
const LEAD_NUM_RE = new RegExp(
  String.raw`^(${NUM_SRC})\.?(?:\s+|(?=[\u3400-\u9fff（(“"]))(\S[\s\S]*)$`,
)
const MID_NUM_RE = new RegExp(String.raw`^([\s\S]{1,90}?)\s+(${NUM_SRC})\.?\s+(\S[\s\S]*)$`)
const TRAIL_NUM_RE = new RegExp(String.raw`^([\s\S]*?\S)\s*(${NUM_SRC})$`)
const DEFINITION_TITLE_RE = /^([^\-—–]{1,60}?)\s*[-—–]\s*([\u3400-\u9fffA-Z“"][\s\S]*)$/
/** `-Term 指…` / `—Term means…` definition markers at a sentence boundary. */
const DEFINITION_MARK_RE = /(^|[。；;）)\]］.]\s*|\s)[-—–]\s*(?=[\u3400-\u9fffA-Z“"])/g
const PIPE_SEP_RE = /^\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)*\|?$/
const LIST_MARKER_RE = /[（(]\s*([a-z]{1,4}|\d{1,2})\s*[）)]/gi
const CJK_RE = /[\u3400-\u9fff]/

function charLength(value: string): number {
  return Array.from(value).length
}

function numberLevel(value: string): number {
  return value.split('.').length
}

/** Section / clause titles: short, no sentence punctuation. */
function isTitleLike(value: string): boolean {
  const text = value.trim()
  if (!text) return false
  if (/[。；;！？!?]/.test(text) || /[，,：:、]$/.test(text)) return false
  if (/\.\s*$/.test(text) && !/\b(?:No|Art|Cl)\.$/i.test(text)) return false
  const limit = CJK_RE.test(text) ? 36 : 72
  if (charLength(text) > limit) return false
  return (text.match(/[，,]/g) ?? []).length <= 1
}

function tokenizePart(part: string, allowTitleSplit: boolean): ClauseToken[] {
  const text = part.trim()
  if (!text) return []
  const only = NUM_ONLY_RE.exec(text)
  if (only) return [{ kind: 'num', value: only[1]! }]
  const tokens: ClauseToken[] = []
  let rest = text
  let section: string | null = null
  const lead = LEAD_NUM_RE.exec(rest)
  if (lead) {
    section = lead[1]!
    rest = lead[2]!.trim()
    // `1.1.3 日期、测试、期限和完工 -基础日期是指…` — titled definitions group.
    const titled = DEFINITION_TITLE_RE.exec(rest)
    if (titled && isTitleLike(titled[1]!)) {
      return [
        { kind: 'text', value: `${section} ${titled[1]!.trim()}` },
        { kind: 'text', value: `-${titled[2]!.trim()}` },
      ]
    }
    tokens.push({ kind: 'num', value: section })
  }
  if (allowTitleSplit || section) {
    const childOf = (value: string) =>
      section ? value.startsWith(`${section}.`) : numberLevel(value) >= 3
    const mid = MID_NUM_RE.exec(rest)
    if (mid && isTitleLike(mid[1]!) && childOf(mid[2]!)) {
      tokens.push({ kind: 'text', value: mid[1]!.trim() })
      tokens.push({ kind: 'num', value: mid[2]! })
      tokens.push({ kind: 'text', value: mid[3]!.trim() })
      return tokens
    }
    const trail = TRAIL_NUM_RE.exec(rest)
    if (trail && isTitleLike(trail[1]!) && childOf(trail[2]!)) {
      tokens.push({ kind: 'text', value: trail[1]!.trim() })
      tokens.push({ kind: 'num', value: trail[2]! })
      return tokens
    }
  }
  tokens.push({ kind: 'text', value: rest })
  return tokens
}

function draftFromTokens(tokens: ClauseToken[]): ClauseDraft {
  if (tokens.length === 0) return {}
  let bodyStart = tokens.length
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!
    if (token.kind !== 'text') continue
    const prev = tokens[index - 1]
    const afterSubClause = prev?.kind === 'num' && numberLevel(prev.value) >= 3
    if (!isTitleLike(token.value) || afterSubClause) {
      bodyStart = index
      break
    }
  }
  let numberIndex = -1
  for (let index = 0; index < bodyStart; index += 1) {
    if (tokens[index]!.kind === 'num') numberIndex = index
  }
  // `1.4 法律和语言` — the number labels a title, not a clause body.
  if (numberIndex >= 0 && tokens.slice(numberIndex + 1, bodyStart).some((t) => t.kind === 'text')) {
    numberIndex = -1
  }
  const headingTokens = tokens.slice(0, numberIndex >= 0 ? numberIndex : bodyStart)
  const heading = headingTokens.map((token) => token.value).join(' ').trim()
  const body = tokens
    .slice(bodyStart)
    .map((token) => token.value)
    .join(' ')
    .trim()
  return {
    heading: heading || undefined,
    number: numberIndex >= 0 ? tokens[numberIndex]!.value : undefined,
    body: body || undefined,
  }
}

function splitPipeRowCells(line: string): string[] {
  const inner = line.trim().replace(/^\|/, '').replace(/\|$/, '')
  return inner.split('|').map((cell) => cell.replace(/<br\s*\/?>/gi, '\n').trim())
}

function draftFromPipeRow(line: string): ClauseDraft {
  const parts = splitPipeRowCells(line).filter(Boolean)
  if (parts.length === 0) return {}
  const tokens = parts.flatMap((part, index) => tokenizePart(part, index < parts.length - 1))
  const draft = draftFromTokens(tokens)
  const textTokens = tokens.filter((token) => token.kind === 'text').length
  // Label/value grids (`|Strike, Riots|2,725,000,000|`) are not clause rows.
  if (!draft.number && !draft.body && textTokens >= 2 && tokens[0]?.kind !== 'num') {
    return { ...draft, foreign: true }
  }
  if (
    !draft.number &&
    draft.heading &&
    draft.body &&
    tokens[0]?.kind !== 'num' &&
    !/^\d/.test(draft.heading)
  ) {
    return { ...draft, foreign: true }
  }
  return draft
}

function nextClauseNumber(value: string): string {
  const parts = value.split('.')
  parts[parts.length - 1] = String(Number(parts[parts.length - 1]) + 1)
  return parts.join('.')
}

/** `5.1.1 …；5.1.2 …` on one line → one line per sub-clause. */
export function splitJammedClauseNumbers(line: string): string[] {
  const lead = LEAD_NUM_RE.exec(line.trim())
  if (!lead) return [line]
  const out: string[] = []
  let current = lead[1]!
  let rest = line.trim()
  for (;;) {
    const next = nextClauseNumber(current)
    const escaped = next.replace(/\./g, '\\.')
    const match = new RegExp(String.raw`[；;。]\s*(${escaped})(?![\d.])\s*(?=\S)`).exec(rest)
    if (!match) break
    const cut = match.index + match[0]!.indexOf(next)
    out.push(rest.slice(0, cut).trim())
    rest = rest.slice(cut).trim()
    current = next
  }
  out.push(rest)
  return out.filter(Boolean)
}

const ALPHA = 'abcdefghijklmnopqrstuvwxyz'
const ROMAN = ['i', 'ii', 'iii', 'iv', 'v', 'vi', 'vii', 'viii', 'ix', 'x', 'xi', 'xii']

function markerSuccessor(prev: string, next: string): boolean {
  const a = prev.toLowerCase()
  const b = next.toLowerCase()
  if (/^\d+$/.test(a) && /^\d+$/.test(b)) {
    const diff = Number(b) - Number(a)
    return diff >= 1 && diff <= 2
  }
  const romanIndex = ROMAN.indexOf(a)
  if (romanIndex >= 0) {
    const nextIndex = ROMAN.indexOf(b)
    return nextIndex > romanIndex && nextIndex <= romanIndex + 2
  }
  if (a.length === 1 && b.length === 1) {
    const diff = ALPHA.indexOf(b) - ALPHA.indexOf(a)
    return diff >= 1 && diff <= 2
  }
  return false
}

/**
 * `任何一方：（a）…；以及（b）…` → lead-in plus one line per item. Only splits
 * a sequence that starts after a colon / line start, so cross-references such
 * as `第3.1款(a)和(b)` stay inline.
 */
export function splitJammedListMarkers(line: string): string[] {
  const text = line.trim()
  const markers = [...text.matchAll(LIST_MARKER_RE)].map((match) => ({
    index: match.index!,
    label: match[1]!,
  }))
  if (markers.length === 0) return [text]
  const cuts: number[] = []
  let prevLabel: string | null = null
  for (const marker of markers) {
    if (prevLabel === null) {
      const before = text.slice(0, marker.index).trimEnd()
      // A line that starts with a marker continues its list from any label.
      if (before !== '' && (!/[：:]$/.test(before) || !/^(?:a|i|1)$/i.test(marker.label))) continue
      if (before !== '') cuts.push(marker.index)
      prevLabel = marker.label
      continue
    }
    if (markerSuccessor(prevLabel, marker.label)) {
      cuts.push(marker.index)
      prevLabel = marker.label
    }
  }
  if (cuts.length === 0) return [text]
  const out: string[] = []
  let start = 0
  for (const cut of cuts) {
    out.push(text.slice(start, cut).trim())
    start = cut
  }
  out.push(text.slice(start).trim())
  return out.filter(Boolean)
}

/** List-item lines inside a clause body (`（a）…`, `(ii) …`, `a) …`). */
export function looksLikeClauseListLine(line: string): boolean {
  return /^(?:[（(]\s*(?:[a-z]{1,4}|\d{1,2})\s*[）)]|[a-z][.)]\s)/i.test(line.trim())
}

/** OCR/English source wraps mid-sentence: `（f） General` + `Conditions of Contract`. */
function continuesLatinWrap(prev: string, line: string): boolean {
  return /[A-Za-z,]$/.test(prev.trim()) && /^[A-Za-z(]/.test(line.trim())
}

/**
 * `-投标文档 指…。-工程量清单…` → one definition per line, dash removed. Only
 * splits when the line opens with a marker or carries several of them, so
 * hyphenated words (`C-ESMP`) stay intact.
 */
export function splitDefinitionItems(line: string): string[] {
  const text = line.trim()
  const cuts: number[] = []
  for (const match of text.matchAll(DEFINITION_MARK_RE)) {
    cuts.push(match.index! + match[1]!.length)
  }
  const opensWithMark = cuts[0] === 0
  const afterSentence = cuts.some((cut) => /[。；;]\s*$/.test(text.slice(0, cut)))
  if (cuts.length === 0 || (!opensWithMark && cuts.length < 2 && !afterSentence)) return [text]
  const out: string[] = []
  if (!opensWithMark) out.push(text.slice(0, cuts[0]).trim())
  cuts.forEach((cut, index) => {
    const piece = text.slice(cut, cuts[index + 1] ?? text.length).trim()
    out.push(piece.replace(/^[-—–]\s*/, ''))
  })
  return out.filter(Boolean)
}

function appendBodyText(body: string[], text: string, newParagraph = false) {
  let fresh = newParagraph
  for (const raw of text.split('\n').flatMap(splitDefinitionItems)) {
    for (const line of splitJammedListMarkers(raw)) {
      if (!line) continue
      const prev = body[body.length - 1]
      // Soft-wrapped source lines (`（f） General` / `Conditions of Contract`).
      if (!fresh && prev && continuesLatinWrap(prev, line) && !looksLikeClauseListLine(line)) {
        body[body.length - 1] = `${prev} ${line}`
        continue
      }
      body.push(line)
      fresh = false
    }
  }
}

function isPipeRow(line: string): boolean {
  return /^\|.*\|$/.test(line.trim())
}

/**
 * Parse a page into clause rows when its body is clause-structured. Returns
 * null for letters, schedules and other pages so they keep the generic layout.
 */
/** A pipe row whose last cell holds paragraphs spans lines until the closing `|`. */
function coalesceMultilinePipeRows(lines: string[]): string[] {
  const out: string[] = []
  let open: string | null = null
  for (const raw of lines) {
    const trimmed = raw.trim()
    if (open !== null) {
      if (isPipeRow(trimmed) || PIPE_SEP_RE.test(trimmed)) {
        out.push(open)
        open = null
      } else {
        if (trimmed) open = `${open}<br>${trimmed}`
        if (/\|$/.test(trimmed)) {
          out.push(open)
          open = null
        }
        continue
      }
    }
    if (/^\|/.test(trimmed) && !/\|$/.test(trimmed) && !PIPE_SEP_RE.test(trimmed)) {
      open = trimmed
      continue
    }
    out.push(raw)
  }
  if (open !== null) out.push(open.endsWith('|') ? open : `${open}|`)
  return out
}

export interface ParseClauseDocumentOptions {
  /** Inside a clause document, a page with a single sub-clause still uses clause layout. */
  allowSingleClause?: boolean
  /** Inside a clause document, a continuation page with no numbers aligns in the body column. */
  allowContinuation?: boolean
}

export interface DocumentClauseLayoutProfile {
  /** True when the document has a section-heading column (`3.1 标题 | 3.1.1 | 正文`). */
  headed: boolean
  firstClausePage: number
  lastClausePage: number
}

export function parseClauseDocument(
  text: string,
  options?: ParseClauseDocumentOptions,
): TranslationClauseDocument | null {
  const lines = coalesceMultilinePipeRows(text.replace(/\r\n/g, '\n').split('\n'))
  const units: { raw: string; draft: ClauseDraft; pipe: boolean }[] = []
  for (const raw of lines) {
    const trimmed = raw.trim()
    if (!trimmed || PIPE_SEP_RE.test(trimmed)) continue
    if (isPipeRow(trimmed)) {
      units.push({ raw: trimmed, draft: draftFromPipeRow(trimmed), pipe: true })
      continue
    }
    const atx = /^#{1,6}\s+(.+)$/.exec(trimmed)
    if (atx) {
      const title = atx[1]!.replace(/\*\*/g, '').trim()
      units.push({ raw: trimmed, draft: { title }, pipe: false })
      continue
    }
    const unbulleted = trimmed.replace(/^[-*•]\s+(?=\d)/, '')
    for (const piece of splitJammedClauseNumbers(unbulleted)) {
      const tokens = tokenizePart(piece, false)
      // An unnumbered prose line is always body text (list items, wraps, `或`).
      const draft: ClauseDraft = tokens.some((token) => token.kind === 'num') || LEAD_NUM_RE.test(piece)
        ? draftFromTokens(tokens)
        : { body: piece }
      units.push({ raw: piece, draft, pipe: false })
    }
  }
  if (units.length === 0) return null

  const sectionOf = (heading: string | undefined) =>
    /^(\d{1,2}(?:\.\d{1,2}){0,3})\b/.exec(heading ?? '')?.[1]
  // `7.1 由罢工者…造成` followed by `7.2 …` is a short clause, not a section title:
  // a numbered heading only titles the sub-clauses that follow it.
  units.forEach((unit, index) => {
    const { draft } = unit
    if (unit.pipe || draft.number || draft.body || !draft.heading) return
    const section = sectionOf(draft.heading)
    if (!section) return
    const next = units[index + 1]?.draft
    const nextNumber = next?.number ?? sectionOf(next?.heading)
    if (nextNumber?.startsWith(`${section}.`) || !next) return
    unit.draft = { number: section, body: draft.heading.slice(section.length).trim() }
  })

  const numberedHeading = (draft: ClauseDraft) => Boolean(draft.heading && /^\d/.test(draft.heading))
  const isClauseStart = (draft: ClauseDraft) => Boolean(draft.number) || numberedHeading(draft)
  const pipeUnits = units.filter((unit) => unit.pipe)
  if (pipeUnits.some((unit) => unit.draft.foreign)) return null
  const numbered = units.filter(
    ({ draft }) =>
      (draft.number || numberedHeading(draft)) && charLength(draft.body ?? '') >= 8,
  ).length
  const minNumbered = options?.allowSingleClause ? 1 : 2
  if (numbered < minNumbered) {
    // Continuation page inside a clause document (e.g. Definitions or long sub-items).
    if (
      options?.allowContinuation &&
      pipeUnits.length === 0 &&
      !units.some((unit) => unit.draft.title) &&
      charLength(text.trim()) >= 30
    ) {
      const body: string[] = []
      for (const unit of units) {
        if (unit.raw) appendBodyText(body, unit.raw, true)
      }
      return body.length > 0 ? { intro: '', rows: [{ body }] } : null
    }
    return null
  }
  const starts = units.filter(({ draft }) => isClauseStart(draft)).length
  if (!options?.allowSingleClause && starts / units.length < 0.25) return null

  // Pipe rows before the first number continue the previous page's clause.
  const firstStart = units.findIndex(({ draft, pipe }) => pipe || isClauseStart(draft))
  const leading = units.slice(0, firstStart)
  const clauseUnits = units.slice(firstStart)

  const rows: TranslationClauseRow[] = []
  let intro = leading.map((unit) => unit.raw).join('\n')
  // Inside a clause document, text before the first number continues the
  // previous page's clause — align it in the body column, not full width.
  if (options?.allowContinuation && leading.length > 0 && !leading.some((unit) => unit.draft.title)) {
    const body: string[] = []
    for (const unit of leading) appendBodyText(body, unit.raw, true)
    if (body.length > 0) rows.push({ body })
    intro = ''
  }
  let pendingHeading: string | undefined
  const flushPending = () => {
    if (pendingHeading) rows.push({ heading: pendingHeading, body: [] })
    pendingHeading = undefined
  }
  for (const { draft, pipe } of clauseUnits) {
    if (draft.title) {
      flushPending()
      rows.push({ title: draft.title, body: [] })
      continue
    }
    if (draft.number) {
      const row: TranslationClauseRow = {
        heading: draft.heading ?? pendingHeading,
        number: draft.number,
        body: [],
      }
      if (draft.heading && pendingHeading) flushPending()
      pendingHeading = undefined
      if (draft.body) appendBodyText(row.body, draft.body)
      rows.push(row)
      continue
    }
    if (draft.heading && !draft.body) {
      flushPending()
      pendingHeading = draft.heading
      continue
    }
    if (draft.heading && draft.body) {
      flushPending()
      const row: TranslationClauseRow = { heading: draft.heading, body: [] }
      appendBodyText(row.body, draft.body)
      rows.push(row)
      continue
    }
    if (!draft.body) continue
    if (pendingHeading) {
      const row: TranslationClauseRow = { heading: pendingHeading, body: [] }
      pendingHeading = undefined
      appendBodyText(row.body, draft.body)
      rows.push(row)
      continue
    }
    const last = rows[rows.length - 1]
    if (last) {
      // A continuation pipe row is its own paragraph; prose lines may be soft wraps.
      appendBodyText(last.body, draft.body, pipe)
      continue
    }
    const row: TranslationClauseRow = { body: [] }
    appendBodyText(row.body, draft.body)
    rows.push(row)
  }
  flushPending()
  return { intro, rows }
}

export function looksLikeClauseDocument(text: string): boolean {
  return parseClauseDocument(text) !== null
}

/**
 * Detect whether a multi-page document is clause-structured, so continuation
 * pages and single-clause pages keep the same column alignment as the rest.
 */
export function resolveDocumentClauseLayout(
  pages: ReadonlyArray<{ pageNumber: number; text: string }>,
): DocumentClauseLayoutProfile | null {
  let nonEmpty = 0
  let headed = false
  let firstClausePage = Infinity
  let lastClausePage = -Infinity
  let matched = 0
  for (const page of pages) {
    const trimmed = page.text.trim()
    if (!trimmed) continue
    nonEmpty += 1
    const doc = parseClauseDocument(trimmed)
    if (!doc) continue
    matched += 1
    if (doc.rows.some((row) => row.heading)) headed = true
    if (page.pageNumber < firstClausePage) firstClausePage = page.pageNumber
    if (page.pageNumber > lastClausePage) lastClausePage = page.pageNumber
  }
  if (matched < 3 || nonEmpty === 0 || matched / nonEmpty < 0.3) return null
  return { headed, firstClausePage, lastClausePage }
}
