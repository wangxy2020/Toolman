import type { DocumentPageLayoutBlock } from './types.js'

/** ODL JSON element with optional nested kids (pages / tables / lists). */
export type OdlJsonNode = {
  type?: string
  content?: string
  'page number'?: number
  'bounding box'?: number[]
  kids?: OdlJsonNode[]
  rows?: OdlJsonNode[]
  cells?: OdlJsonNode[]
  'list items'?: OdlJsonNode[]
}

export type OdlJsonDocument = {
  kids?: OdlJsonNode[]
  pages?: Array<{
    pageNumber?: number
    number?: number
    width?: number
    height?: number
    text?: string
    content?: string
  }>
  metadata?: {
    width?: number
    height?: number
    pageCount?: number
    page_count?: number
    pages?: number
  }
  'number of pages'?: number
  pageCount?: number
  page_count?: number
  width?: number
  height?: number
}

type RawOdlBox = {
  pageNumber: number
  text: string
  left: number
  bottom: number
  right: number
  top: number
}

function isFinitePositive(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

/** Resolve page size in PDF points from ODL JSON metadata / page records. */
export function resolveOdlJsonPageSize(json: OdlJsonDocument | null | undefined): {
  pageWidth?: number
  pageHeight?: number
} {
  if (!json) return {}
  if (isFinitePositive(json.metadata?.width) && isFinitePositive(json.metadata?.height)) {
    return { pageWidth: json.metadata.width, pageHeight: json.metadata.height }
  }
  if (isFinitePositive(json.width) && isFinitePositive(json.height)) {
    return { pageWidth: json.width, pageHeight: json.height }
  }
  const first = json.pages?.[0]
  if (first && isFinitePositive(first.width) && isFinitePositive(first.height)) {
    return { pageWidth: first.width, pageHeight: first.height }
  }
  return {}
}

function childCollections(node: OdlJsonNode): OdlJsonNode[][] {
  const out: OdlJsonNode[][] = []
  if (Array.isArray(node.kids) && node.kids.length) out.push(node.kids)
  if (Array.isArray(node.rows) && node.rows.length) out.push(node.rows)
  if (Array.isArray(node.cells) && node.cells.length) out.push(node.cells)
  if (Array.isArray(node['list items']) && node['list items'].length) {
    out.push(node['list items'])
  }
  return out
}

function parseBoundingBox(raw: unknown): { left: number; bottom: number; right: number; top: number } | null {
  if (!Array.isArray(raw) || raw.length < 4) return null
  const left = Number(raw[0])
  const bottom = Number(raw[1])
  const right = Number(raw[2])
  const top = Number(raw[3])
  if (![left, bottom, right, top].every((value) => Number.isFinite(value))) return null
  if (!(right > left) || !(top > bottom)) return null
  return { left, bottom, right, top }
}

function collectRawBoxes(json: OdlJsonDocument): RawOdlBox[] {
  const boxes: RawOdlBox[] = []

  const visit = (node: OdlJsonNode): void => {
    const pageNumber = node['page number']
    const content = typeof node.content === 'string' ? node.content.trim() : ''
    const box = parseBoundingBox(node['bounding box'])
    if (typeof pageNumber === 'number' && pageNumber > 0 && content && box) {
      boxes.push({
        pageNumber,
        text: content,
        left: box.left,
        bottom: box.bottom,
        right: box.right,
        top: box.top,
      })
    }
    for (const children of childCollections(node)) {
      for (const child of children) visit(child)
    }
  }

  if (Array.isArray(json.kids)) {
    for (const kid of json.kids) visit(kid)
  }
  return boxes
}

function inferPageSizeFromRaw(boxes: RawOdlBox[]): { pageWidth?: number; pageHeight?: number } {
  let maxRight = 0
  let maxTop = 0
  for (const box of boxes) {
    maxRight = Math.max(maxRight, box.right)
    maxTop = Math.max(maxTop, box.top)
  }
  return {
    ...(maxRight > 0 ? { pageWidth: maxRight } : {}),
    ...(maxTop > 0 ? { pageHeight: maxTop } : {}),
  }
}

/**
 * Walk ODL hierarchical JSON (`kids` / tables / lists) and collect text elements
 * with PDF-point bounding boxes → {@link DocumentPageLayoutBlock}.
 *
 * ODL bbox is `[left, bottom, right, top]` (bottom-left origin) — same space as
 * pdf.js scale=1 / Phase A layout blocks.
 *
 * Prefer explicit `pageWidth`/`pageHeight`; otherwise use JSON metadata, then
 * bbox extents (caller should rewrite dims from pdf.js when available).
 */
export function extractLayoutBlocksFromOdlJson(
  json: OdlJsonDocument | null | undefined,
  pageWidth?: number,
  pageHeight?: number,
): Map<number, DocumentPageLayoutBlock[]> {
  const byPage = new Map<number, DocumentPageLayoutBlock[]>()
  if (!json?.kids?.length) return byPage

  const raw = collectRawBoxes(json)
  if (raw.length === 0) return byPage

  const fromMeta = resolveOdlJsonPageSize(json)
  const fromBoxes = inferPageSizeFromRaw(raw)
  const width = pageWidth && pageWidth > 0
    ? pageWidth
    : fromMeta.pageWidth ?? fromBoxes.pageWidth
  const height = pageHeight && pageHeight > 0
    ? pageHeight
    : fromMeta.pageHeight ?? fromBoxes.pageHeight
  if (!(width && width > 0 && height && height > 0)) return byPage

  for (const box of raw) {
    const boxHeight = Math.max(0, box.top - box.bottom)
    const block: DocumentPageLayoutBlock = {
      text: box.text,
      x: box.left,
      y: box.bottom,
      width: box.right - box.left,
      height: boxHeight,
      pageWidth: width,
      pageHeight: height,
      // OCR boxes lack font metadata — use box height as Mirror fontSize proxy.
      ...(boxHeight > 0 ? { fontSize: boxHeight } : {}),
    }
    const list = byPage.get(box.pageNumber) ?? []
    list.push(block)
    byPage.set(box.pageNumber, list)
  }

  for (const [, blocks] of byPage) {
    // Reading order: top-to-bottom, then left-to-right (PDF y grows up).
    blocks.sort((left, right) => {
      const leftTop = left.y + (left.height ?? 0)
      const rightTop = right.y + (right.height ?? 0)
      const dy = rightTop - leftTop
      if (Math.abs(dy) > 1) return dy
      return left.x - right.x
    })
  }

  return byPage
}

/**
 * Rewrite block page dimensions (e.g. after pdf.js metadata is available).
 * Scales x/y/width/height with the page so CSS % placement stays faithful.
 */
export function rescaleOdlLayoutBlocks(
  blocks: DocumentPageLayoutBlock[],
  pageWidth: number,
  pageHeight: number,
): DocumentPageLayoutBlock[] {
  if (!(pageWidth > 0) || !(pageHeight > 0) || blocks.length === 0) return blocks
  return blocks.map((block) => {
    const fromW = block.pageWidth
    const fromH = block.pageHeight
    if (!(fromW > 0) || !(fromH > 0)) {
      return { ...block, pageWidth, pageHeight }
    }
    if (Math.abs(fromW - pageWidth) < 0.5 && Math.abs(fromH - pageHeight) < 0.5) {
      return block
    }
    const sx = pageWidth / fromW
    const sy = pageHeight / fromH
    return {
      ...block,
      x: block.x * sx,
      y: block.y * sy,
      ...(block.width != null ? { width: block.width * sx } : {}),
      ...(block.height != null ? { height: block.height * sy } : {}),
      ...(block.fontSize != null ? { fontSize: block.fontSize * sy } : {}),
      pageWidth,
      pageHeight,
    }
  })
}
