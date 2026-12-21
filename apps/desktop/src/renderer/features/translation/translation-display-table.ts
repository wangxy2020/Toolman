import { looksLikeClauseDocument } from './translation-display-clauses'

const MONEY_CELL_RE = /^[\d,]+(?:\.\d+)?(?:\s*(?:TZS|USD|EUR|CNY|RMB|元))?$/i
const HEADER_HINT_RE =
  /项目|金额|索赔|依据|数量|单价|合计|名称|风险|限额|自付|免赔|保额|保险|责任|损失|损害|Item|Amount|Claim|Basis|Description|Qty|Unit|Total|Risk|Limit|Deductible|Excess|Insured|Liability|Property/i
const TABLE_OUTRO_RE = /(?:因此|为此|故此|据此|综上|我方提及|我们请求|We refer|Accordingly)/
// No \\b — CJK is not a JS "word" char, so \\b after 部分 never matches.
const SECTION_CELL_RE = /^第[一二三四五六七八九十百零\d]+部分/
const SEP_CELL_RE = /^:?-{3,}:?$/

export function looksLikeMoneyCell(cell: string): boolean {
  return MONEY_CELL_RE.test(cell.trim().replace(/[()（）]/g, ''))
}

function splitPipeCells(value: string): string[] {
  return value
    .split('|')
    .map((cell) => cell.trim())
    .filter((cell, index, all) => !(cell === '' && (index === 0 || index === all.length - 1)))
}

const CELL_BR_PLACEHOLDER = '\uE000'

/**
 * Keep GFM pipe rows intact when ODL soft-wraps mid-cell or embeds `<br>`.
 * Unprotected breaks turn a 4-col header into `|Claim Item|Original Invoice` +
 * `Amount (TZS)|…` and the block layout only "recognizes" 2 columns.
 */
export function coalescePipeTableLines(text: string): string {
  const protectedText = text.replace(/\r\n/g, '\n').replace(/<br\s*\/?>/gi, CELL_BR_PLACEHOLDER)
  const out: string[] = []
  for (const raw of protectedText.split('\n')) {
    const line = raw.trimEnd()
    const prev = out.length > 0 ? out[out.length - 1]! : null
    const trimmedPrev = prev?.trim() ?? ''
    const trimmed = line.trim()
    if (
      prev !== null &&
      /^\|/.test(trimmedPrev) &&
      !/\|\s*$/.test(trimmedPrev) &&
      trimmed !== ''
    ) {
      out[out.length - 1] = `${trimmedPrev} ${trimmed}`
      continue
    }
    out.push(line)
  }
  // Inside pipe rows, spaces keep columns stable (newlines would shred rows).
  // Outside pipes (letterhead HTML with <br>), restore hard breaks — never
  // collapse crest lines into a single spaced sentence.
  return out
    .map((line) =>
      /^\s*\|/.test(line)
        ? line.replaceAll(CELL_BR_PLACEHOLDER, ' ')
        : line.replaceAll(CELL_BR_PLACEHOLDER, '<br>'),
    )
    .join('\n')
}

function findPipeParenGroup(
  text: string,
  open: string,
  close: string,
): { start: number; end: number; inner: string } | null {
  let from = 0
  while (from < text.length) {
    const start = text.indexOf(open, from)
    if (start < 0) return null
    let depth = 0
    let closed = false
    for (let index = start; index < text.length; index += 1) {
      const char = text[index]
      if (char === open) depth += 1
      if (char === close) depth -= 1
      if (depth !== 0) continue
      closed = true
      const inner = text.slice(start + open.length, index)
      if (inner.includes('|') && splitPipeCells(inner).length >= 2) {
        return { start, end: index, inner }
      }
      from = index + 1
      break
    }
    if (!closed) return null
  }
  return null
}

function isSeparatorCell(cell: string): boolean {
  return SEP_CELL_RE.test(cell.trim())
}

function looksLikeHeaderCells(cells: string[]): boolean {
  const filled = cells.map((cell) => cell.trim()).filter(Boolean)
  if (filled.length < 2) return false
  const joined = filled.join(' ')
  if (!HEADER_HINT_RE.test(joined)) return false
  // Data rows often say "Claimed in full" — require short label-like cells, no money.
  if (filled.some((cell) => looksLikeMoneyCell(cell))) return false
  // Schedule data cells (长风险描述) must not win over real headers when trying width=4/5.
  if (filled.some((cell) => Array.from(cell).length > 40)) return false
  if (filled.some((cell) => /[，。；;]/.test(cell))) return false
  return true
}

/** Drop empty spacer columns the model inserts between real headers (`|风险| |限额|`). */
function keepIndicesForHeader(header: string[]): number[] {
  const keep = header
    .map((cell, index) => (cell.trim() ? index : -1))
    .filter((index) => index >= 0)
  return keep.length >= 2 && keep.length < header.length ? keep : header.map((_, index) => index)
}

function applyColumnKeep(row: string[], keep: number[], width: number): string[] {
  const padded = [...row, ...Array.from({ length: Math.max(0, width - row.length) }, () => '')]
  return keep.map((index) => padded[index] ?? '')
}

/**
 * Model often dumps a whole GFM table on one line:
 * `|风险| |限额| |---|---| |row|…|`. Split at the `|---` run so header/data align.
 */
function splitCellsAtGfmSeparator(cells: string[]): { before: string[]; after: string[] } | null {
  let sepStart = -1
  let sepEnd = -1
  for (let index = 0; index < cells.length; index += 1) {
    if (isSeparatorCell(cells[index]!)) {
      if (sepStart < 0) sepStart = index
      sepEnd = index + 1
      continue
    }
    if (sepStart >= 0) break
  }
  if (sepStart < 0 || sepEnd - sepStart < 2) return null
  const before = cells.slice(0, sepStart)
  while (before.length > 0 && !before[before.length - 1]!.trim()) before.pop()
  const after = cells.slice(sepEnd)
  while (after.length > 0 && !after[0]!.trim()) after.shift()
  if (before.length < 2 || after.length < 2) return null
  return { before, after }
}

function peelTrailingProse(cell: string): { cell: string; outro: string } {
  const match = cell.match(new RegExp(`^(.*?)(?:[。.]\\s*)?(${TABLE_OUTRO_RE.source}.*)$`, 'i'))
  if (!match?.[1] || !match[2]) return { cell, outro: '' }
  const before = match[1].trim()
  if (looksLikeMoneyCell(before) || /合计|总计|Total/i.test(before) || before.length <= 24) {
    return { cell: before, outro: match[2].trim() }
  }
  return { cell, outro: '' }
}

function padShortRow(row: string[], columns: number): string[] {
  if (row.length >= columns) return row.slice(0, columns)
  if (row.length === 2 && looksLikeMoneyCell(row[1] ?? '')) {
    return [row[0] ?? '', ...Array.from({ length: columns - 2 }, () => ''), row[1] ?? '']
  }
  return [...row, ...Array.from({ length: columns - row.length }, () => '')]
}

function peelRowOutro(row: string[]): { row: string[]; outro: string } {
  if (row.length === 0) return { row, outro: '' }
  const lastIndex = row.length - 1
  const peeled = peelTrailingProse(row[lastIndex] ?? '')
  if (!peeled.outro) return { row, outro: '' }
  const next = [...row]
  next[lastIndex] = peeled.cell
  return { row: next, outro: peeled.outro }
}

const PROSE_CELL_START_RE =
  /^(?:Dear\b|We\s+refer|In\s+our\s+(?:letter|view)|Through\s+letters?|Accordingly\b|Therefore\b|Following\b|The\s+Contractor|我方提及|根据贵|因此，|为此，)/i

function looksLikeProseTableCell(cell: string): boolean {
  const text = cell.replace(/\s+/g, ' ').trim()
  if (!text || looksLikeMoneyCell(text)) return false
  const len = Array.from(text).length
  if (PROSE_CELL_START_RE.test(text) && len >= 24) return true
  return len >= 90 && /[,.，。]/.test(text) && !looksLikeMoneyCell(text)
}

function takeTableRows(
  cells: string[],
  columns: number,
  options?: { keep?: number[]; stopOnNewHeader?: boolean },
): { rows: string[][]; leftover: string; leadingProse: string } {
  const keep = options?.keep ?? columnsRange(columns)
  const rows: string[][] = []
  const leadingProse: string[] = []
  const deferredProse: string[] = []
  let index = 0

  const parkProse = (text: string) => {
    const chunk = text.replace(/\s+/g, ' ').trim()
    if (!chunk) return
    if (rows.length === 0) leadingProse.push(chunk)
    else deferredProse.push(chunk)
  }

  while (index + columns <= cells.length) {
    const raw = cells.slice(index, index + columns)
    const row = applyColumnKeep(raw, keep, columns)
    const filled = row.map((cell) => cell.trim()).filter(Boolean)
    const first = (filled[0] ?? '').replace(/\s+/g, ' ').trim()
    // Next schedule / section — leave remainder for a second table or prose.
    if (
      options?.stopOnNewHeader &&
      rows.length > 0 &&
      (SECTION_CELL_RE.test(first) || looksLikeHeaderCells(row))
    ) {
      break
    }
    // Letter openers glued into the pipe stream are paragraphs, not claim rows.
    // Keep the text in intro/outro — never delete the slice.
    if (PROSE_CELL_START_RE.test(first) && looksLikeProseTableCell(first)) {
      parkProse(first)
      index += columns
      continue
    }
    if (looksLikeProseTableCell(first) && row.slice(1).every((cell) => !String(cell).trim())) {
      parkProse(first)
      index += columns
      continue
    }
    if (filled.length === 0) {
      index += columns
      continue
    }
    rows.push(row)
    index += columns
  }
  let leftover = deferredProse.join('\n')
  if (rows.length > 0) {
    const peeledLast = peelRowOutro(rows[rows.length - 1]!)
    rows[rows.length - 1] = peeledLast.row
    leftover = [leftover, peeledLast.outro].filter(Boolean).join('\n')
  }
  const tail = cells.slice(index)
  if (tail.length === 0) {
    return { rows, leftover, leadingProse: leadingProse.join('\n') }
  }
  const peeledTail = peelRowOutro(tail)
  leftover = [leftover, peeledTail.outro].filter(Boolean).join('\n')
  const nextTail = peeledTail.row
  if (
    nextTail.length >= 1 &&
    nextTail.length < columns &&
    !(options?.stopOnNewHeader && looksLikeHeaderCells(applyColumnKeep(nextTail, keep, columns)))
  ) {
    const padded = applyColumnKeep(padShortRow(nextTail, columns), keep, columns)
    if (padded.some((cell) => cell.trim())) rows.push(padded)
    return { rows, leftover, leadingProse: leadingProse.join('\n') }
  }
  const leftoverCells = nextTail.filter((cell) => cell.trim() && !isSeparatorCell(cell))
  return {
    rows,
    leftover: [leftover, leftoverCells.length > 0 ? `|${leftoverCells.join('|')}|` : '']
      .filter(Boolean)
      .join('\n'),
    leadingProse: leadingProse.join('\n'),
  }
}

function columnsRange(columns: number): number[] {
  return Array.from({ length: columns }, (_, index) => index)
}

function isPlausibleTable(headers: string[], rows: string[][]): boolean {
  if (headers.length < 2 || rows.length < 1) return false
  if (looksLikeHeaderCells(headers)) return true
  const moneyCount = rows.flat().filter(looksLikeMoneyCell).length
  return moneyCount >= Math.max(2, rows.length)
}

type ReconstructedTable = {
  intro: string
  headers: string[]
  rows: string[][]
  outro: string
}

function tableFromHeaderAndRest(
  intro: string,
  headers: string[],
  rest: string,
): ReconstructedTable | null {
  if (headers.length < 2) return null
  const dataCells = splitPipeCells(rest.replace(/^[:：]\s*/, ''))
  if (dataCells.length === 0) return null
  const { rows, leftover, leadingProse } = takeTableRows(dataCells, headers.length)
  if (!isPlausibleTable(headers, rows)) return null
  return {
    intro: [intro, leadingProse].filter((part) => part.trim()).join('\n').trim(),
    headers,
    rows,
    outro: leftover.trim(),
  }
}

function reconstructFromSeparatedCells(
  before: string[],
  after: string[],
  intro = '',
): ReconstructedTable | null {
  const columns = before.length
  const keep = keepIndicesForHeader(before)
  const headers = applyColumnKeep(before, keep, columns)
  if (!looksLikeHeaderCells(headers)) return null
  const { rows, leftover, leadingProse } = takeTableRows(after, columns, {
    keep,
    stopOnNewHeader: true,
  })
  const usable = rows.filter((row) => row.some((cell) => cell.trim()))
  if (!isPlausibleTable(headers, usable)) return null
  return {
    intro: [intro, leadingProse].filter((part) => part.trim()).join('\n').trim(),
    headers,
    rows: usable,
    outro: leftover.trim(),
  }
}

const SCHEDULE_TITLE_RE =
  /^(扩展和分项限额\s*[-–—]?\s*TZS|Extensions and Sub\s*limits?\s*[-–—]?\s*TZS)\s*/i
const SCHEDULE_VALUE_RE = new RegExp(
  [
    String.raw`\d{1,3}(?:,\d{3})+(?:\.\d+)?(?:\s*(?:任意一次事故及累计|any one occurrence and in aggregate))?`,
    String.raw`按[^，,]{2,40}包括`,
    String.raw`Included\s+as\s+per[^.，,]{0,48}`,
    String.raw`索赔的\d+%`,
    String.raw`\d+%\s*of\s+claim`,
    String.raw`不承保`,
    String.raw`Not\s+Insured`,
    String.raw`Included`,
    String.raw`包括`,
  ].join('|'),
  'gi',
)

function scheduleHeadersFor(sample: string): string[] {
  return /[\u4e00-\u9fff]/.test(sample) ? ['项目', '限额'] : ['Item', 'Limit']
}

function looksLikeScheduleLabel(label: string): boolean {
  const text = label.trim()
  if (!text) return false
  // Letter sentences must not become schedule rows.
  if (/^(Dear|We\s+refer|Subject|我方提及|因此|为此|敬启者)/i.test(text)) return false
  if (/[。！？]$/.test(text)) return false
  const len = Array.from(text).length
  return len >= 2 && len <= 96
}

/**
 * Rebuild 2-column extension/sub-limit schedules from tab rows or glued prose
 * (models often drop `|` / `<table>` and emit「标签 金额标签 金额」).
 * Only runs for clear schedule pages — never ordinary letters with a few amounts.
 */
function reconstructTwoColumnSchedule(text: string): ReconstructedTable | null {
  const trimmed = text.trim()
  if (!trimmed) return null
  // Pipe / GFM dumps use the pipe reconstructor — never steal claim grids that
  // merely contain money amounts (parenthetical `|col|col|` headers, etc.).
  if (trimmed.includes('|')) return null

  const compact = trimmed.replace(/\s+/g, ' ').trim()
  const hasScheduleTitle = SCHEDULE_TITLE_RE.test(compact)
  const lineRows: string[][] = []
  let intro = ''
  const lines = trimmed.split(/\n/).map((line) => line.trim()).filter(Boolean)
  let outroStart = lines.length
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!
    if (lineRows.length === 0 && SCHEDULE_TITLE_RE.test(line) && !line.includes('\t')) {
      intro = line.match(SCHEDULE_TITLE_RE)?.[1]?.trim() ?? line
      const rest = line.replace(SCHEDULE_TITLE_RE, '').trim()
      if (rest) {
        // Title glued to first label — use prose splitter on the whole page.
        lineRows.length = 0
        break
      }
      continue
    }
    if (line.includes('\t')) {
      const cells = line.split('\t').map((cell) => cell.trim()).filter(Boolean)
      if (cells.length >= 2 && looksLikeScheduleLabel(cells[0]!)) {
        lineRows.push([cells[0]!, cells.slice(1).join(' ')])
        continue
      }
    }
    // Alternating label / value only when this is already a titled schedule page.
    const next = lines[index + 1]
    if (
      hasScheduleTitle &&
      next &&
      !line.includes('\t') &&
      looksLikeScheduleLabel(line) &&
      (looksLikeMoneyCell(next) ||
        /^(不承保|包括|Included|Not\s+Insured|索赔的\d+%|\d+%\s*of\s+claim|按)/i.test(next))
    ) {
      lineRows.push([line, next])
      index += 1
      continue
    }
    if (lineRows.length > 0) {
      // Keep footer / following sections instead of truncating the page.
      outroStart = index
      break
    }
  }

  if (
    lineRows.length >= 4 &&
    lineRows.filter((row) => looksLikeMoneyCell(row[1] ?? '')).length >= 3 &&
    lineRows.every((row) => looksLikeScheduleLabel(row[0] ?? ''))
  ) {
    return {
      intro,
      headers: scheduleHeadersFor(lineRows[0]?.[0] ?? ''),
      rows: lineRows,
      outro: lines.slice(outroStart).join('\n').trim(),
    }
  }

  // Glued prose walls — only with an explicit Extensions / 分项限额 title.
  if (!hasScheduleTitle) return null
  let work = compact
  const title = work.match(SCHEDULE_TITLE_RE)
  if (title) {
    intro = title[1]!.trim()
    work = work.slice(title[0].length).trim()
  }
  const rows: string[][] = []
  let cursor = 0
  for (const match of work.matchAll(SCHEDULE_VALUE_RE)) {
    const index = match.index ?? 0
    const label = work.slice(cursor, index).trim()
    const value = match[0]!.trim()
    if (label && looksLikeScheduleLabel(label)) rows.push([label, value])
    cursor = index + match[0]!.length
  }
  if (rows.length < 4) return null
  const moneyOrStatus = rows.filter((row) => {
    const value = row[1] ?? ''
    return (
      looksLikeMoneyCell(value) ||
      /^\d{1,3}(?:,\d{3})+/.test(value) ||
      /^(不承保|包括|Included|Not\s+Insured|索赔的\d+%|\d+%\s*of\s+claim|按)/i.test(value)
    )
  }).length
  if (moneyOrStatus < 3) return null
  return {
    intro,
    headers: scheduleHeadersFor(rows[0]?.[0] ?? ''),
    rows,
    outro: work.slice(cursor).trim(),
  }
}

/** Rebuild a claim-style table from model prose that used `|` as cell separators. */
export function reconstructTranslationTable(text: string): ReconstructedTable | null {
  const trimmed = coalescePipeTableLines(text.trim().replace(/｜/g, '|'))
  if (!trimmed) return null

  const schedule = reconstructTwoColumnSchedule(trimmed)
  if (schedule) return schedule

  if (!trimmed.includes('|')) return null

  const grouped =
    findPipeParenGroup(trimmed, '（', '）') ?? findPipeParenGroup(trimmed, '(', ')')
  if (grouped) {
    const table = tableFromHeaderAndRest(
      trimmed.slice(0, grouped.start),
      splitPipeCells(grouped.inner),
      trimmed.slice(grouped.end + 1),
    )
    if (table) return table
  }

  const lines = trimmed.split('\n').map((line) => line.trim()).filter(Boolean)
  // One-line / jammed GFM with a mid-line `|---` run (insurance schedules).
  // Skip when `|---|` already sits on its own row — multiline path handles that.
  const separatorOwnsLine = lines.some((line) => {
    if (!line.includes('|')) return false
    const cells = splitPipeCells(line)
    return cells.length > 0 && cells.every((cell) => !cell || isSeparatorCell(cell))
  })
  if (!separatorOwnsLine) {
    const separated = splitCellsAtGfmSeparator(splitPipeCells(trimmed))
    if (separated) {
      const table = reconstructFromSeparatedCells(separated.before, separated.after)
      if (table) return table
    }
  }

  const isSepCells = (cells: string[]) =>
    cells.length > 0 && cells.every((cell) => !cell || isSeparatorCell(cell))
  const stripPipeLine = (line: string) =>
    splitPipeCells(line)
      .filter((cell) => cell && !isSeparatorCell(cell))
      .join(' ')
      .trim()

  // Multiline GFM / pipe grids: find a real header row, skip `|---` separators,
  // and keep letter paragraphs (including pipe-wrapped letterhead) in intro.
  if (lines.some((line) => line.includes('|'))) {
    type RowKind = { index: number; cells: string[]; line: string }
    const pipeRows: RowKind[] = []
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index]!
      if (!line.includes('|')) continue
      const cells = splitPipeCells(line)
      if (isSepCells(cells)) continue
      if (cells.length < 2) continue
      pipeRows.push({ index, cells, line })
    }
    // Prefer the widest header-like row so a soft-wrapped 2-cell fragment
    // (`Claim Item|Original Invoice`) does not beat the real 4-col header.
    let headerAt = -1
    for (let index = 0; index < pipeRows.length; index += 1) {
      const row = pipeRows[index]!
      const keep = keepIndicesForHeader(row.cells)
      const headers = applyColumnKeep(row.cells, keep, row.cells.length)
      if (!looksLikeHeaderCells(headers)) continue
      if (headerAt < 0 || headers.length > keepIndicesForHeader(pipeRows[headerAt]!.cells).length) {
        headerAt = index
      }
    }
    if (headerAt >= 0) {
      const header = pipeRows[headerAt]!
      const keep = keepIndicesForHeader(header.cells)
      const columns = header.cells.length
      const headers = applyColumnKeep(header.cells, keep, columns)
      const body: string[][] = []
      let firstDataIndex = -1
      let lastDataIndex = header.index
      for (const row of pipeRows.slice(headerAt + 1)) {
        if (row.cells.length !== columns) {
          // Letter paragraphs pipe-wrapped under the header — keep scanning.
          if (body.length === 0) continue
          break
        }
        const squeezed = applyColumnKeep(row.cells, keep, columns)
        // Stop before another header-like row (rare mid-page grids).
        if (looksLikeHeaderCells(squeezed) && body.length > 0) break
        if (SECTION_CELL_RE.test((squeezed[0] ?? '').trim()) && body.length > 0) break
        // Letter paragraphs padded into the column width stay out of the grid.
        const filled = squeezed.map((cell) => cell.trim()).filter(Boolean)
        if (
          filled.length === 1 &&
          Array.from(filled[0]!).length >= 48 &&
          !looksLikeMoneyCell(filled[0]!)
        ) {
          if (body.length === 0) continue
          break
        }
        if (filled.length === 0) continue
        if (firstDataIndex < 0) firstDataIndex = row.index
        body.push(squeezed)
        lastDataIndex = row.index
      }
      if (isPlausibleTable(headers, body)) {
        const collectProse = (from: number, to: number) => {
          const parts: string[] = []
          for (let index = from; index < to; index += 1) {
            const line = lines[index]!
            if (!line.includes('|')) {
              parts.push(line)
              continue
            }
            const cells = splitPipeCells(line)
            if (isSepCells(cells)) continue
            const flat = stripPipeLine(line)
            if (flat) parts.push(flat)
          }
          return parts
        }
        const dataStart = firstDataIndex >= 0 ? firstDataIndex : header.index + 1
        const introParts = [
          ...collectProse(0, header.index),
          // Pipe-wrapped letter lines between header and first data row.
          ...collectProse(header.index + 1, dataStart),
        ]
        const outroParts = collectProse(lastDataIndex + 1, lines.length)
        return {
          intro: introParts.join('\n').trim(),
          headers,
          rows: body,
          outro: outroParts.join('\n').trim(),
        }
      }
    }
  }

  const cells = splitPipeCells(trimmed).filter((cell) => !isSeparatorCell(cell))
  for (const columns of [5, 4, 3]) {
    if (cells.length < columns * 2) continue
    const rawHeaders = cells.slice(0, columns)
    const keep = keepIndicesForHeader(rawHeaders)
    const headers = applyColumnKeep(rawHeaders, keep, columns)
    if (!looksLikeHeaderCells(headers)) continue
    const { rows, leftover, leadingProse } = takeTableRows(cells.slice(columns), columns, {
      keep,
      stopOnNewHeader: true,
    })
    if (!isPlausibleTable(headers, rows)) continue
    return {
      intro: leadingProse.trim(),
      headers,
      rows,
      outro: leftover.trim(),
    }
  }

  // Follow-on schedule section without a repeated header row:
  // `|第二部分|- 周边财产|归被保险人…|2,725,000,000|…|`
  if (SECTION_CELL_RE.test(cells[0] ?? '')) {
    let cursor = 1
    let intro = cells[0]!
    if (
      cells[1] &&
      Array.from(cells[1]).length <= 24 &&
      !looksLikeMoneyCell(cells[1]) &&
      !SECTION_CELL_RE.test(cells[1])
    ) {
      intro = `${cells[0]} ${cells[1]}`.replace(/\s+/g, ' ').trim()
      cursor = 2
    }
    const rest = cells.slice(cursor)
    for (const columns of [3, 2]) {
      if (rest.length < columns) continue
      const { rows, leftover, leadingProse } = takeTableRows(rest, columns, {
        stopOnNewHeader: true,
      })
      const usable = rows.filter((row) => row.some((cell) => cell.trim()))
      if (usable.length === 0) continue
      if (!usable.flat().some((cell) => looksLikeMoneyCell(cell))) continue
      const headers =
        columns === 3
          ? ['被保险项目', '赔偿限额 (TZS)', '自付额 (TZS)']
          : ['项目', '金额']
      return {
        intro: [intro, leadingProse].filter((part) => part.trim()).join('\n').trim(),
        headers,
        rows: usable,
        outro: leftover.trim(),
      }
    }
  }
  return reconstructExplicitGfmTable(trimmed)
}

export function unjamGfmTableLines(text: string): string[] {
  const out: string[] = []
  let colCount = 0
  const pushRow = (cells: string[]) => out.push(`|${cells.join('|')}|`)
  const pushJammedRows = (cells: string[]) => {
    let index = 0
    while (index < cells.length) {
      pushRow(cells.slice(index, index + colCount))
      index += colCount
      if (cells[index] === '') index += 1
    }
  }
  for (const rawLine of text.replace(/\r\n/g, '\n').split('\n')) {
    const line = rawLine.trim()
    if (!line.includes('|')) {
      colCount = 0
      out.push(line)
      continue
    }
    const cells = splitPipeCells(line)
    const sepStart = cells.findIndex((cell) => isSeparatorCell(cell))
    if (sepStart >= 0) {
      let sepEnd = sepStart
      while (sepEnd < cells.length && isSeparatorCell(cells[sepEnd]!)) sepEnd += 1
      colCount = sepEnd - sepStart
      const header = cells.slice(0, sepStart)
      if (header[header.length - 1] === '') header.pop()
      if (header.length > 0) pushRow(header)
      pushRow(cells.slice(sepStart, sepEnd))
      const rest = cells.slice(sepEnd)
      if (rest[0] === '') rest.shift()
      pushJammedRows(rest)
    } else if (colCount > 0 && cells.length >= colCount * 2) {
      pushJammedRows(cells)
    } else {
      out.push(line)
    }
  }
  return out
}

/**
 * Fallback for explicit GFM tables (`|...|` + `|---|---|` + rows) whose header row
 * does not match invoice/schedule keywords (e.g. contract clause continuation tables).
 */
function reconstructExplicitGfmTable(text: string): ReconstructedTable | null {
  const lines = unjamGfmTableLines(text)
  for (let index = 0; index < lines.length - 1; index += 1) {
    const headerLine = lines[index]!
    const sepLine = lines[index + 1]!
    if (!headerLine.includes('|') || !sepLine.includes('|')) continue
    const sepCells = splitPipeCells(sepLine)
    if (sepCells.length < 2 || !sepCells.every((cell) => isSeparatorCell(cell))) continue
    const headerCells = splitPipeCells(headerLine)
    if (headerCells.length < 2) continue
    const colCount = Math.max(headerCells.length, sepCells.length)
    const pad = (row: string[]) =>
      Array.from({ length: colCount }, (_, col) => row[col] ?? '')
    const rows: string[][] = []
    let cursor = index + 2
    while (cursor < lines.length) {
      const rowLine = lines[cursor]!
      if (!rowLine.includes('|')) break
      const rowCells = splitPipeCells(rowLine)
      if (rowCells.length === 0 || rowCells.every((cell) => isSeparatorCell(cell))) break
      rows.push(pad(rowCells))
      cursor += 1
    }
    if (rows.length === 0) continue
    return {
      intro: lines.slice(0, index).join('\n').trim(),
      headers: pad(headerCells),
      rows,
      outro: lines.slice(cursor).join('\n').trim(),
    }
  }
  return null
}

function looksLikeTranslationTable(text: string, markdown?: string): boolean {
  const body = `${markdown ?? ''}\n${text}`
  if (/<table\b/i.test(body)) return true
  if (/^\s*\|.+\|/m.test(body) && /\|[-: ]{3,}\|/.test(body)) return true
  return reconstructTranslationTable(text) != null
}

/**
 * Tight table 字号 only for schedule-dense pages. Letter pages that merely
 * contain a claim table keep prose 字号 so maximize stays readable.
 */
export function usesDenseTablePageFit(text: string, markdown?: string): boolean {
  const body = (markdown ?? text).trim()
  if (!body || !looksLikeTranslationTable(body)) return false
  // Clause pages render as prose clauses, not a grid — keep the prose 字号.
  if (looksLikeClauseDocument(unjamGfmTableLines(body).join('\n'))) return false
  const withoutGrid = body
    .replace(/<table\b[\s\S]*?<\/table>/gi, ' ')
    .replace(/^\s*\|.*\|\s*$/gm, ' ')
    .replace(/\|/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return Array.from(withoutGrid).length < 180
}
