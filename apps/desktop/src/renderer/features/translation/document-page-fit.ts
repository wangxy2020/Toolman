/**
 * Paper-like body size for the PDF page box (≈11pt on screen at typical pane scale).
 * Locked per window bucket — not remesured on page flip / refresh.
 */
export const DOCUMENT_FIT_FONT_MAX = 11
/** Readable floor if a legacy content-fit path still runs. */
export const DOCUMENT_FIT_FONT_MIN = 9.5
export const DOCUMENT_FIT_LINE_MAX = 1.45
export const DOCUMENT_FIT_LINE_MIN = 1.35
export const DOCUMENT_FIT_PAD_MAX = 12
export const DOCUMENT_FIT_PAD_MIN = 8
/**
 * Floor for uniform scale when locked 字号 still overflows the PDF box.
 * Right pane must not scroll — dense pages shrink via scale instead.
 */
export const DOCUMENT_FIT_SCALE_MIN = 0.62

/** Dense schedule grids stay slightly smaller than letter prose. */
export const DOCUMENT_FIT_TABLE_FONT_MAX = 10
export const DOCUMENT_FIT_TABLE_FONT_MIN = 9
export const DOCUMENT_FIT_TABLE_LINE_MAX = 1.35
export const DOCUMENT_FIT_TABLE_LINE_MIN = 1.2
export const DOCUMENT_FIT_TABLE_PAD_MAX = 10
export const DOCUMENT_FIT_TABLE_PAD_MIN = 6

export type DocumentPageFitCaps = {
  fontMax: number
  fontMin: number
  lineMax: number
  lineMin: number
  padMax: number
  padMin: number
}

export const DOCUMENT_PAGE_FIT_PROSE_CAPS: DocumentPageFitCaps = {
  fontMax: DOCUMENT_FIT_FONT_MAX,
  fontMin: DOCUMENT_FIT_FONT_MIN,
  lineMax: DOCUMENT_FIT_LINE_MAX,
  lineMin: DOCUMENT_FIT_LINE_MIN,
  padMax: DOCUMENT_FIT_PAD_MAX,
  padMin: DOCUMENT_FIT_PAD_MIN,
}

export const DOCUMENT_PAGE_FIT_TABLE_CAPS: DocumentPageFitCaps = {
  fontMax: DOCUMENT_FIT_TABLE_FONT_MAX,
  fontMin: DOCUMENT_FIT_TABLE_FONT_MIN,
  lineMax: DOCUMENT_FIT_TABLE_LINE_MAX,
  lineMin: DOCUMENT_FIT_TABLE_LINE_MIN,
  padMax: DOCUMENT_FIT_TABLE_PAD_MAX,
  padMin: DOCUMENT_FIT_TABLE_PAD_MIN,
}

export type DocumentPageFitStyle = {
  fontSize: number
  lineHeight: number
  padding: number
  scale: number
}

export const DOCUMENT_PAGE_FIT_RESET: DocumentPageFitStyle = {
  fontSize: DOCUMENT_FIT_FONT_MAX,
  lineHeight: DOCUMENT_FIT_LINE_MAX,
  padding: DOCUMENT_FIT_PAD_MAX,
  scale: 1,
}

export function documentPageFitReset(caps: DocumentPageFitCaps = DOCUMENT_PAGE_FIT_PROSE_CAPS): DocumentPageFitStyle {
  return {
    fontSize: caps.fontMax,
    lineHeight: caps.lineMax,
    padding: caps.padMax,
    scale: 1,
  }
}

function round1(value: number): number {
  return Math.round(value * 10) / 10
}

function round2(value: number): number {
  return Math.round(value * 100) / 100
}

/** Shrink 字号 and 行距 so translation stays inside the PDF page height. */
export function resolveDocumentPageFit(
  contentHeight: number,
  boxHeight: number,
  caps: DocumentPageFitCaps = DOCUMENT_PAGE_FIT_PROSE_CAPS,
): Omit<DocumentPageFitStyle, 'scale'> {
  if (boxHeight < 1 || contentHeight <= boxHeight + 1) {
    return {
      fontSize: caps.fontMax,
      lineHeight: caps.lineMax,
      padding: caps.padMax,
    }
  }
  const ratio = boxHeight / contentHeight
  return {
    fontSize: Math.max(caps.fontMin, round1(caps.fontMax * ratio)),
    lineHeight: Math.max(caps.lineMin, round2(caps.lineMax * (0.82 + 0.18 * ratio))),
    padding: Math.max(caps.padMin, Math.round(caps.padMax * (0.55 + 0.45 * ratio))),
  }
}

/** Further shrink an already-applied type after wrapping is re-measured. */
export function tightenDocumentPageFit(
  current: Omit<DocumentPageFitStyle, 'scale'>,
  contentHeight: number,
  boxHeight: number,
  caps: DocumentPageFitCaps = DOCUMENT_PAGE_FIT_PROSE_CAPS,
): Omit<DocumentPageFitStyle, 'scale'> {
  if (boxHeight < 1 || contentHeight <= boxHeight + 1) return current
  const ratio = boxHeight / contentHeight
  return {
    fontSize: Math.max(caps.fontMin, round1(current.fontSize * ratio)),
    lineHeight: Math.max(caps.lineMin, round2(current.lineHeight * (0.82 + 0.18 * ratio))),
    padding: Math.max(caps.padMin, Math.round(current.padding * (0.55 + 0.45 * ratio))),
  }
}

/**
 * Uniform scale so content fits the PDF page box without a right-pane scrollbar.
 * Never returns 1 while overflowing — clip+scroll is forbidden in the target pane.
 */
export function resolveDocumentPageFitScale(contentHeight: number, boxHeight: number): number {
  if (boxHeight < 1 || contentHeight <= boxHeight + 1) return 1
  return Math.min(1, Math.max(DOCUMENT_FIT_SCALE_MIN, boxHeight / contentHeight))
}

/**
 * Collapse leftover layout height after `transform: scale` (origin top-left).
 * Without this, the unscaled box stays tall inside overflow:hidden and scroll
 * anchoring can park the viewport at the bottom of the page card.
 */
export function resolveDocumentPageFitCollapseMargin(
  contentHeight: number,
  scale: number,
): number {
  if (contentHeight < 1 || scale >= 0.999) return 0
  const clamped = Math.min(1, Math.max(DOCUMENT_FIT_SCALE_MIN, scale))
  return -Math.round(contentHeight * (1 - clamped))
}

/** Inner content box height — padding must not inflate the fit scale. */
export function resolveDocumentPageFitAvailableHeight(
  boxHeight: number,
  paddingTop: number,
  paddingBottom: number,
): number {
  return Math.max(1, boxHeight - Math.max(0, paddingTop) - Math.max(0, paddingBottom))
}

export function isSameDocumentPageFit(
  left: Pick<DocumentPageFitRecord, 'fontSize' | 'lineHeight' | 'padding' | 'scale' | 'boxWidth' | 'boxHeight'>,
  right: Pick<DocumentPageFitRecord, 'fontSize' | 'lineHeight' | 'padding' | 'scale' | 'boxWidth' | 'boxHeight'>,
): boolean {
  return (
    Math.abs(left.fontSize - right.fontSize) < 0.15 &&
    Math.abs(left.lineHeight - right.lineHeight) < 0.03 &&
    Math.abs(left.padding - right.padding) < 1 &&
    Math.abs(left.scale - right.scale) < 0.01 &&
    Math.abs(left.boxWidth - right.boxWidth) < 2 &&
    Math.abs(left.boxHeight - right.boxHeight) < 2
  )
}

/** Ignore ResizeObserver noise from padding/type tweaks so fit does not loop. */
export function isNegligibleDocumentFitBoxChange(
  measured: Pick<DocumentPageFitRecord, 'boxWidth' | 'boxHeight'>,
  boxWidth: number,
  boxHeight: number,
): boolean {
  return Math.abs(boxWidth - measured.boxWidth) < 2 && Math.abs(boxHeight - measured.boxHeight) < 2
}

/**
 * Remount / flip can reuse a saved fit when the window width bucket still matches.
 * Height is ignored — 字号 is locked to the window, not content density.
 */
export function canReuseDocumentPageFit(
  saved: DocumentPageFitRecord | null | undefined,
  boxWidth: number,
  _boxHeight: number,
  caps: DocumentPageFitCaps = DOCUMENT_PAGE_FIT_PROSE_CAPS,
): boolean {
  if (!saved || saved.boxWidth < 1) return false
  if (shouldRemeasureDocumentPageFitForWidth(saved.boxWidth, boxWidth)) return false
  const widthCaps = resolveDocumentPageFitCapsForWidth(boxWidth, caps)
  // Window-locked fits sit at fontMax for the bucket; allow small legacy drift.
  if (saved.fontSize > widthCaps.fontMax + 0.15) return false
  if (saved.fontSize < widthCaps.fontMin - 0.15) return false
  // Old fits that crushed with scale < 0.85 must remeasure for readability.
  if (saved.scale < DOCUMENT_FIT_SCALE_MIN - 0.01) return false
  return true
}

/**
 * Stable paper size for the current window bucket — no content-height 字号 shrink.
 * Dense pages use fit scale (not scrollbars) so flip keeps the same type size.
 */
export function resolveDocumentPageLockedFit(
  boxWidth: number,
  boxHeight: number,
  caps: DocumentPageFitCaps = DOCUMENT_PAGE_FIT_PROSE_CAPS,
  previousWidth?: number | null,
): DocumentPageFitRecord {
  const previousBucket =
    previousWidth != null && previousWidth > 0
      ? resolveDocumentPageFitWidthBucket(previousWidth)
      : null
  const widthCaps = resolveDocumentPageFitCapsForWidth(boxWidth, caps, previousBucket)
  return {
    fontSize: widthCaps.fontMax,
    lineHeight: widthCaps.lineMax,
    padding: widthCaps.padMax,
    scale: 1,
    boxWidth,
    boxHeight,
  }
}

export function applyDocumentPageFitVars(el: HTMLElement, style: DocumentPageFitStyle): void {
  el.style.setProperty('--tm-doc-fit-font', `${style.fontSize}px`)
  el.style.setProperty('--tm-doc-fit-lead', String(style.lineHeight))
  el.style.setProperty('--tm-doc-fit-pad', `${style.padding}px`)
  el.style.setProperty('--tm-doc-fit-scale', String(style.scale))
}

/** Saved into each page's Markdown so reopen does not remount-measure. */
export type DocumentPageFitRecord = DocumentPageFitStyle & {
  boxWidth: number
  boxHeight: number
}

const FIT_COMMENT_RE = /<!--\s*tm-doc-fit\b([^>]*)-->\s*/gi
const FIT_ATTR_RE = /([a-zA-Z]+)\s*=\s*"([^"]*)"/g

function readFinite(value: string | undefined, fallback: number): number {
  const next = Number.parseFloat(value ?? '')
  return Number.isFinite(next) ? next : fallback
}

/** Remove persisted fit metadata so it never paints in the right pane. */
export function stripDocumentPageFitComment(text: string): string {
  return text.replace(FIT_COMMENT_RE, '').trim()
}

export function splitDocumentPageFitMarkdown(text: string): {
  fit: DocumentPageFitRecord | null
  body: string
} {
  const trimmed = text.trim()
  const match = FIT_COMMENT_RE.exec(trimmed)
  FIT_COMMENT_RE.lastIndex = 0
  if (!match || match.index !== 0) {
    return { fit: null, body: stripDocumentPageFitComment(trimmed) }
  }

  const attrs = new Map<string, string>()
  const raw = match[1] ?? ''
  for (const part of raw.matchAll(FIT_ATTR_RE)) {
    attrs.set(part[1]!, part[2]!)
  }

  const fit = {
    fontSize: readFinite(attrs.get('fontSize'), DOCUMENT_FIT_FONT_MAX),
    lineHeight: readFinite(attrs.get('lineHeight'), DOCUMENT_FIT_LINE_MAX),
    padding: readFinite(attrs.get('padding'), DOCUMENT_FIT_PAD_MAX),
    scale: readFinite(attrs.get('scale'), 1),
    boxWidth: readFinite(attrs.get('boxWidth'), 0),
    boxHeight: readFinite(attrs.get('boxHeight'), 0),
  }
  const body = stripDocumentPageFitComment(trimmed)
  return {
    fit: fit.boxWidth > 0 && fit.boxHeight > 0 ? fit : null,
    body,
  }
}

export function writeDocumentPageFitMarkdown(body: string, fit: DocumentPageFitRecord): string {
  const { body: clean } = splitDocumentPageFitMarkdown(body)
  const comment = `<!-- tm-doc-fit fontSize="${round1(fit.fontSize)}" lineHeight="${round2(fit.lineHeight)}" padding="${Math.round(fit.padding)}" scale="${round2(fit.scale)}" boxWidth="${Math.round(fit.boxWidth)}" boxHeight="${Math.round(fit.boxHeight)}" -->`
  return clean ? `${comment}\n\n${clean}` : comment
}

/**
 * Only two layout sizes matter for 字号: default window vs maximized.
 * Continuous width interpolation caused many visible steps while dragging.
 */
export type DocumentPageFitWidthBucket = 'default' | 'maximized'

/** Page-pane widths at/above this enter the maximized layout. */
export const DOCUMENT_FIT_MAXIMIZED_WIDTH = 640
/**
 * Leave maximized only below this — hysteresis so scrollbar / layout jitter
 * around the threshold does not flip 字号 while scrolling.
 */
export const DOCUMENT_FIT_MAXIMIZED_EXIT_WIDTH = 600

export function resolveDocumentPageFitWidthBucket(
  boxWidth: number,
  previousBucket?: DocumentPageFitWidthBucket | null,
): DocumentPageFitWidthBucket {
  const width = boxWidth || 0
  if (previousBucket === 'maximized') {
    return width >= DOCUMENT_FIT_MAXIMIZED_EXIT_WIDTH ? 'maximized' : 'default'
  }
  return width >= DOCUMENT_FIT_MAXIMIZED_WIDTH ? 'maximized' : 'default'
}

/**
 * Discrete 字号 caps for default vs maximized — no in-between steps.
 * Maximized is slightly larger so the wide pane stays readable.
 */
export function resolveDocumentPageFitCapsForWidth(
  boxWidth: number,
  base: DocumentPageFitCaps = DOCUMENT_PAGE_FIT_PROSE_CAPS,
  previousBucket?: DocumentPageFitWidthBucket | null,
): DocumentPageFitCaps {
  const bucket = resolveDocumentPageFitWidthBucket(boxWidth, previousBucket)
  if (bucket === 'default') {
    return { ...base }
  }
  // One step up when maximized — stay close to PDF-like body size.
  return {
    fontMax: round1(base.fontMax + 1),
    fontMin: round1(base.fontMin + 1),
    lineMax: base.lineMax,
    lineMin: base.lineMin,
    padMax: base.padMax + 2,
    padMin: base.padMin + 1,
  }
}

/** Remeasure 字号 only when crossing default ↔ maximized (with hysteresis). */
export function shouldRemeasureDocumentPageFitForWidth(
  previousWidth: number,
  nextWidth: number,
): boolean {
  if (previousWidth < 1 || nextWidth < 1) return true
  const previousBucket = resolveDocumentPageFitWidthBucket(previousWidth)
  const nextBucket = resolveDocumentPageFitWidthBucket(nextWidth, previousBucket)
  return previousBucket !== nextBucket
}

/**
 * Same bucket → keep type. Cross default/maximized → remap within the new caps
 * (one step, not a continuous scale with the drag).
 */
export function scaleDocumentPageFitForBox(
  saved: DocumentPageFitRecord,
  boxWidth: number,
  _boxHeight: number,
  caps: DocumentPageFitCaps = DOCUMENT_PAGE_FIT_PROSE_CAPS,
): DocumentPageFitStyle {
  const previousBucket = resolveDocumentPageFitWidthBucket(saved.boxWidth)
  const widthCaps = resolveDocumentPageFitCapsForWidth(boxWidth, caps, previousBucket)
  const scale =
    saved.scale >= DOCUMENT_FIT_SCALE_MIN ? Math.min(1, saved.scale) : 1
  if (!shouldRemeasureDocumentPageFitForWidth(saved.boxWidth, boxWidth)) {
    return {
      fontSize: Math.max(widthCaps.fontMin, Math.min(widthCaps.fontMax, round1(saved.fontSize))),
      lineHeight: saved.lineHeight,
      padding: Math.max(widthCaps.padMin, Math.min(widthCaps.padMax, Math.round(saved.padding))),
      scale,
    }
  }
  const previousCaps = resolveDocumentPageFitCapsForWidth(saved.boxWidth, caps)
  const span = Math.max(0.01, previousCaps.fontMax - previousCaps.fontMin)
  const t = Math.max(0, Math.min(1, (saved.fontSize - previousCaps.fontMin) / span))
  const nextFont = round1(
    widthCaps.fontMin + t * (widthCaps.fontMax - widthCaps.fontMin),
  )
  return {
    fontSize: Math.max(widthCaps.fontMin, Math.min(widthCaps.fontMax, nextFont)),
    lineHeight: saved.lineHeight,
    padding: Math.max(widthCaps.padMin, Math.min(widthCaps.padMax, Math.round(saved.padding))),
    scale: 1,
  }
}
