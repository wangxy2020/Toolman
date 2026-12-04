import {
  peelOcrPageRegionHtml,
  relocateMisplacedOcrHeader,
  wrapOcrPageRegionsHtml,
  type OcrPageRegionConsensus,
} from '@toolman/shared'
import { coalescePipeTableLines } from './translation-display-table'
import { reflowTranslationDisplayLines } from './translation-paragraphs'
import { repairSmashedLatinWords, zipLetterRefDateRows } from './latin-word-spacing'
import {
  flattenLayoutHtmlTable,
  hasGfmTableMarkup,
  hasHtmlMarkup,
  htmlDataTableToPipeMarkdown,
  htmlPreviewToVisibleText,
  isLayoutGfmTable,
  isLayoutHtmlTable,
  looksLikeProsePipeRow,
  normalizeGfmTableMarkup,
  repairDocumentPreviewTables,
  stripBrokenGfmTableNoise,
} from './translation-page-source-quality'

const GFM_SEP_CELL_RE = /^:?-{3,}:?$/
const GFM_SEP_ROW_RE = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?\s*$/
const GFM_PIPE_ROW_RE = /^\s*\|.+\|\s*$/

function splitPipeCells(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '')
  return trimmed.split('|').map((cell) => cell.trim())
}

/**
 * Flatten 1-column letterhead stubs (`|address|\n|---|`) to prose, but keep
 * multi-column claim/schedule GFM tables as pipes so parse uses the same
 * heading/paragraph/table block layout as translate.
 */
function finishParseLayoutPlain(text: string): string {
  // P0/P1 Mirror: fix smashed TitleCase tokens, then pair Ref + Date on one row.
  return zipLetterRefDateRows(repairSmashedLatinWords(text.trim()))
}

export function prepareParseLayoutPlain(text: string): string {
  // Coalesce soft-wrapped / <br> pipe rows BEFORE normalize so a 4-col claim
  // header is not shredded into a 2-cell fragment.
  const body = normalizeGfmTableMarkup(coalescePipeTableLines(text))
  if (!body.trim()) return ''
  if (!/\|/.test(body)) return finishParseLayoutPlain(reflowTranslationDisplayLines(body))

  const lines = body.split('\n')
  const out: string[] = []
  let index = 0
  while (index < lines.length) {
    const line = lines[index] ?? ''
    const next = lines[index + 1] ?? ''
    if (GFM_PIPE_ROW_RE.test(line.trim()) && GFM_SEP_ROW_RE.test(next.trim())) {
      const headers = splitPipeCells(line)
      const sepCells = splitPipeCells(next)
      const colCount = Math.max(headers.length, sepCells.length, 1)
      index += 2
      const rows: string[][] = []
      const leadingProse: string[] = []
      const trailingProse: string[] = []
      let seenData = false
      while (index < lines.length && GFM_PIPE_ROW_RE.test((lines[index] ?? '').trim())) {
        const cells = splitPipeCells(lines[index]!)
        if (cells.length > 0 && cells.every((cell) => !cell || GFM_SEP_CELL_RE.test(cell))) {
          break
        }
        if (colCount > 1 && looksLikeProsePipeRow(cells, colCount)) {
          const flat = cells
            .map((cell) => cell.replace(/<br\s*\/?>/gi, '\n').trim())
            .filter(Boolean)
            .join(' ')
          if (!seenData) leadingProse.push(flat)
          else trailingProse.push(flat)
          index += 1
          continue
        }
        seenData = true
        rows.push(cells)
        index += 1
      }
      if (colCount <= 1) {
        // Letterhead / layout stub → prose lines (never a fake 1-col table).
        for (const cell of [...headers, ...rows.flat()]) {
          const flat = cell.replace(/<br\s*\/?>/gi, '\n').trim()
          if (flat) out.push(flat)
        }
        continue
      }
      for (const line of leadingProse) if (line) out.push(line)
      // Real data grid — keep GFM pipes for buildTranslationDisplayBlocks.
      out.push(`|${headers.join('|')}|`)
      out.push(`|${Array.from({ length: colCount }, () => '---').join('|')}|`)
      for (const row of rows) {
        const padded = Array.from({ length: colCount }, (_, i) => row[i] ?? '')
        out.push(`|${padded.join('|')}|`)
      }
      for (const line of trailingProse) if (line) out.push(line)
      continue
    }
    out.push(line)
    index += 1
  }

  let plain = out.join('\n')
  if (isLayoutGfmTable(plain) && !hasGfmTableMarkup(plain)) {
    plain = stripBrokenGfmTableNoise(plain)
  }
  // Reflow prose only — never reflow inside pipe rows (would break columns).
  const chunks = plain.replace(/\n{3,}/g, '\n\n').split('\n')
  const reflowed: string[] = []
  let proseBuf: string[] = []
  const flushProse = () => {
    if (proseBuf.length === 0) return
    const block = reflowTranslationDisplayLines(proseBuf.join('\n'))
    if (block) reflowed.push(block)
    proseBuf = []
  }
  for (const line of chunks) {
    if (/^\s*\|/.test(line)) {
      flushProse()
      reflowed.push(line)
      continue
    }
    proseBuf.push(line)
  }
  flushProse()
  return finishParseLayoutPlain(reflowed.join('\n'))
}

/**
 * Prefer plain text for relocate/reflow. If cache fed back wrapped region HTML,
 * peel markers first so prepareParseLayoutPlain never runs coalescePipeTableLines
 * over crest `<br>` (that collapsed letterhead into one spaced line).
 */
function layoutSourceForParsePlain(layoutSource: string): string {
  const marked = peelOcrPageRegionHtml(layoutSource)
  if (!marked || (!marked.header.trim() && !marked.footer.trim())) return layoutSource
  return [marked.header, marked.body, marked.footer]
    .filter((part) => part.trim())
    .join('\n\n')
    .trim()
}

/** Final parse-preview text for one page (what applyParseResults caches). */
export function resolveParseDisplayContent(
  plain: string,
  markdown: string,
  rawPlain: string,
  rawMarkdown: string,
  consensus?: OcrPageRegionConsensus | null,
): { displayPlain: string; displayMarkdown: string } {
  const layoutSource = rawMarkdown.trim() || rawPlain.trim() || markdown.trim() || plain.trim()

  // Real ODL HTML data tables → GFM pipes for the shared block layout (same as
  // translate). Layout HTML → prose. Keeping raw <table> here made parse look
  // fine in theory, but translate flattened cells into a Chinese prose wall.
  if (hasHtmlMarkup(layoutSource) && /<table\b/i.test(layoutSource)) {
    if (isLayoutHtmlTable(layoutSource)) {
      const flattened = reflowTranslationDisplayLines(flattenLayoutHtmlTable(layoutSource))
      const fullVisible = htmlPreviewToVisibleText(layoutSource)
      if (
        flattened.trim() &&
        Array.from(flattened).length + 40 >= Array.from(fullVisible).length
      ) {
        return { displayPlain: flattened, displayMarkdown: flattened }
      }
      const repaired = repairDocumentPreviewTables(layoutSource)
      return {
        displayPlain: htmlPreviewToVisibleText(repaired),
        displayMarkdown: repaired,
      }
    }
    const repaired = repairDocumentPreviewTables(layoutSource)
    const pipes = htmlDataTableToPipeMarkdown(repaired)
    if (pipes) {
      const layoutPlain = prepareParseLayoutPlain(pipes)
      return { displayPlain: layoutPlain, displayMarkdown: layoutPlain }
    }
    return {
      displayPlain: htmlPreviewToVisibleText(repaired),
      displayMarkdown: repaired,
    }
  }

  // GFM / pipes: same layout input as translate — plain + data pipes, NOT HTML.
  // Converting to <table> here is what mixed letter paragraphs into cells.
  // Relocate after reflow: reflow may insert blanks inside a letterhead cluster;
  // line-based relocate still peels the full crest + keeps address footers last.
  // Prefer cross-page consensus when progressive parse has ≥2 pages.
  // Peel wrapped caches to plain before reflow so crest <br> survive re-entry.
  const layoutPlain = relocateMisplacedOcrHeader(
    prepareParseLayoutPlain(layoutSourceForParsePlain(layoutSource)),
    consensus,
  )
  // Wrap from already-ordered plain with the same consensus once. Do not feed
  // pre-wrapped HTML back through relocate+wrap (avoids region double-render).
  return {
    displayPlain: layoutPlain,
    displayMarkdown: wrapOcrPageRegionsHtml(layoutPlain, consensus),
  }
}
