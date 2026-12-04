/**
 * Mount current ±1 only. Larger overscan (3 → 7 dual-pane rows) made scanned
 * PDF flips stutter from ResizeObserver + canvas + right-pane fit work.
 */
export const DOCUMENT_PAGE_OVERSCAN = 1
/** First page and later pages keep the same mounted row count (current ± overscan, shifted at the ends). */
export const DOCUMENT_PAGE_WINDOW_SIZE = DOCUMENT_PAGE_OVERSCAN * 2 + 1
/** Prefetch/page-object warm batch only — keep small so scroll does not fight paints. */
export const PDF_VIEWER_PAGE_BATCH = 4
export const DOCUMENT_ROW_PANE_PAD_TOP = 12
export const DOCUMENT_ROW_GAP = 16
/** Blank below the last page — same as the gap between dual-pane rows. */
export const DOCUMENT_LIST_END_PAD = DOCUMENT_ROW_GAP
export const MIN_MEASURED_ROW_HEIGHT = 48

export function estimateDocumentPageBodyHeight(pageBoxWidth: number, pageAspect: number | null): number {
  const width = Math.max(160, pageBoxWidth || 400)
  const aspect = pageAspect && pageAspect > 0 ? pageAspect : 792 / 612
  return Math.round(width * aspect)
}

export function estimateDocumentRowHeight(pageBoxWidth: number, pageAspect: number | null): number {
  return DOCUMENT_ROW_PANE_PAD_TOP + estimateDocumentPageBodyHeight(pageBoxWidth, pageAspect) + DOCUMENT_ROW_GAP
}

export function resolvePdfViewerPageBatch(
  currentPage: number,
  totalPages: number,
  batchSize = PDF_VIEWER_PAGE_BATCH,
): { startPage: number; endPage: number } {
  const total = Math.max(1, Math.floor(totalPages) || 1)
  const size = Math.max(1, Math.floor(batchSize) || 1)
  const current = Math.max(1, Math.min(total, Math.floor(currentPage) || 1))
  const startPage = Math.floor((current - 1) / size) * size + 1
  return { startPage, endPage: Math.min(startPage + size - 1, total) }
}

export function resolveDocumentPageWindow(
  currentPage: number,
  totalPages: number,
  overscan = DOCUMENT_PAGE_OVERSCAN,
  batchSize?: number,
): { startPage: number; endPage: number } {
  if (batchSize && batchSize > 0) {
    return resolvePdfViewerPageBatch(currentPage, totalPages, batchSize)
  }
  const total = Math.max(1, Math.floor(totalPages) || 1)
  const current = Math.max(1, Math.min(total, Math.floor(currentPage) || 1))
  let start = current - overscan
  let end = current + overscan
  if (end > total) {
    start -= end - total
    end = total
  }
  if (start < 1) {
    end += 1 - start
    start = 1
  }
  return {
    startPage: Math.max(1, start),
    endPage: Math.min(total, end),
  }
}

export function pageFromScrollTop(scrollTop: number, rowHeight: number, totalPages: number): number {
  const total = Math.max(1, Math.floor(totalPages) || 1)
  if (rowHeight < 1) return 1
  return Math.max(1, Math.min(total, Math.floor(Math.max(0, scrollTop) / rowHeight) + 1))
}

export function resolveMeasuredRowHeight(
  pageNumber: number,
  measured: ReadonlyMap<number, number>,
  fallbackHeight: number,
): number {
  const exact = measured.get(pageNumber)
  if (exact && exact > 0) return exact
  if (measured.size > 0) {
    let sum = 0
    for (const height of measured.values()) sum += height
    return Math.max(1, Math.round(sum / measured.size))
  }
  return Math.max(1, fallbackHeight)
}

/**
 * Map scroll position → focused page.
 * Uses a focus line inside the viewport (not only the top edge) and pins to the
 * last page near max scroll — otherwise a short final page stays soft forever
 * because sharp upgrades still target N-1 while the user is looking at N.
 */
export function pageFromMeasuredScrollTop(
  scrollTop: number,
  totalPages: number,
  getRowHeight: (pageNumber: number) => number,
  viewportHeight = 0,
): number {
  const total = Math.max(1, Math.floor(totalPages) || 1)
  const heights: number[] = []
  let contentHeight = 0
  for (let page = 1; page <= total; page += 1) {
    const height = Math.max(1, getRowHeight(page))
    heights.push(height)
    contentHeight += height
  }

  const yTop = Math.max(0, scrollTop)
  const viewport = Math.max(0, Math.floor(viewportHeight) || 0)
  const scrollableHeight = contentHeight + DOCUMENT_LIST_END_PAD

  if (viewport > 0 && scrollableHeight > viewport) {
    const maxScroll = scrollableHeight - viewport
    if (yTop >= maxScroll - 4) return total
  }

  const focusY =
    viewport > 0
      ? yTop + Math.min(viewport * 0.45, Math.max(120, viewport * 0.35))
      : yTop

  let offset = 0
  for (let index = 0; index < total; index += 1) {
    const height = heights[index]!
    if (focusY < offset + height) return index + 1
    offset += height
  }
  return total
}

export function documentWindowSpacers(
  startPage: number,
  endPage: number,
  totalPages: number,
  rowHeight: number,
): { top: number; bottom: number } {
  const total = Math.max(1, Math.floor(totalPages) || 1)
  const start = Math.max(1, startPage)
  const end = Math.max(start, endPage)
  return {
    top: Math.max(0, start - 1) * rowHeight,
    bottom: Math.max(0, total - end) * rowHeight + DOCUMENT_LIST_END_PAD,
  }
}

export function documentWindowSpacersFromHeights(
  startPage: number,
  endPage: number,
  totalPages: number,
  getRowHeight: (pageNumber: number) => number,
): { top: number; bottom: number } {
  const total = Math.max(1, Math.floor(totalPages) || 1)
  const start = Math.max(1, startPage)
  const end = Math.max(start, Math.min(total, endPage))
  let top = 0
  for (let page = 1; page < start; page += 1) top += Math.max(1, getRowHeight(page))
  let bottom = 0
  for (let page = end + 1; page <= total; page += 1) bottom += Math.max(1, getRowHeight(page))
  return { top, bottom: bottom + DOCUMENT_LIST_END_PAD }
}

export function offsetToPage(
  pageNumber: number,
  getRowHeight: (page: number) => number,
): number {
  const page = Math.max(1, Math.floor(pageNumber) || 1)
  let top = 0
  for (let index = 1; index < page; index += 1) top += Math.max(1, getRowHeight(index))
  return top
}

/** Keep scroll position when unmounted pages move into the spacer; only correct measurement changes. */
export function topSpacerScrollAdjustment(
  startPageChanged: boolean,
  previousTop: number,
  nextTop: number,
): number {
  if (startPageChanged || previousTop <= 0 || nextTop === previousTop) return 0
  return nextTop - previousTop
}
