/**
 * Floor for the per-page uniform scale. The right pane never scrolls, so dense
 * pages shrink instead; below this the text would be unreadable anyway.
 */
export const DOCUMENT_FIT_SCALE_MIN = 0.5

function round1(value: number): number {
  return Math.round(value * 10) / 10
}

function round2(value: number): number {
  return Math.round(value * 100) / 100
}

/** First guess for the scale: plain height ratio, clamped to [floor, 1]. */
export function resolveDocumentPageFitScale(contentHeight: number, boxHeight: number): number {
  if (boxHeight < 1 || contentHeight <= boxHeight + 1) return 1
  return Math.min(1, Math.max(DOCUMENT_FIT_SCALE_MIN, boxHeight / contentHeight))
}

/**
 * Largest scale whose scaled content fits `available`. `measureHeight(scale)`
 * returns the unscaled content height with the content laid out at
 * `100% / scale` width, so a smaller scale rewraps into fewer lines.
 */
export function searchDocumentPageFitScale(
  measureHeight: (scale: number) => number,
  available: number,
  steps = 4,
): number {
  if (available < 1) return 1
  const natural = measureHeight(1)
  if (natural <= available + 1) return 1
  // Wider layout never gets taller, so the plain ratio always fits.
  let lo = resolveDocumentPageFitScale(natural, available)
  let hi = 1
  for (let i = 0; i < steps && hi - lo > 0.005; i += 1) {
    const mid = (lo + hi) / 2
    if (measureHeight(mid) * mid <= available + 1) lo = mid
    else hi = mid
  }
  return Math.max(DOCUMENT_FIT_SCALE_MIN, Math.floor(lo * 100) / 100)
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

export type DocumentPageFitStyle = {
  fontSize: number
  lineHeight: number
  padding: number
  scale: number
}

/** Saved into each page's Markdown so reopen paints the last scale first. */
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
    fontSize: readFinite(attrs.get('fontSize'), 11),
    lineHeight: readFinite(attrs.get('lineHeight'), 1.45),
    padding: readFinite(attrs.get('padding'), 12),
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
