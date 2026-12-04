import type { OcrPageRegions } from './ocr-page-region-detect.js'
import { dedupeBodyAgainstRegions } from './ocr-page-region-dedupe.js'

const PAGE_REGION_DIV_RE =
  /^<div\b[^>]*class=["'][^"']*\btm-doc-page-(header|footer)\b[^"']*["'][^>]*>([\s\S]*?)<\/div>\s*/i

function escapeHtmlText(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function regionToHtml(className: string, text: string): string {
  return `<div class="${className}">${escapeHtmlText(text).replace(/\n/g, '<br>')}</div>`
}

function htmlRegionToText(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .trim()
}

export function peelOcrPageRegionHtml(text: string): OcrPageRegions | null {
  let working = text.trim()
  let header = ''
  let footer = ''
  const head = PAGE_REGION_DIV_RE.exec(working)
  if (head?.[1]?.toLowerCase() === 'header') {
    header = htmlRegionToText(head[2] ?? '')
    working = working.slice(head[0].length).trim()
  }
  const footMatch = working.match(
    /<div\b[^>]*class=["'][^"']*\btm-doc-page-footer\b[^"']*["'][^>]*>([\s\S]*?)<\/div>\s*$/i,
  )
  if (footMatch) {
    footer = htmlRegionToText(footMatch[1] ?? '')
    working = working.slice(0, footMatch.index).trim()
  }
  if (!header && !footer) return null
  return {
    header,
    body: dedupeBodyAgainstRegions(working, header, footer),
    footer,
  }
}

export function wrapOcrPageRegionsParts(regions: OcrPageRegions): string {
  const parts: string[] = []
  if (regions.header.trim()) parts.push(regionToHtml('tm-doc-page-header', regions.header.trim()))
  if (regions.body.trim()) parts.push(regions.body.trim())
  if (regions.footer.trim()) parts.push(regionToHtml('tm-doc-page-footer', regions.footer.trim()))
  return parts.join('\n\n').trim()
}
