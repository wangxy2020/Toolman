import { useLayoutEffect, useRef, type CSSProperties, type RefObject } from 'react'
import {
  resolveDocumentPageFitAvailableHeight,
  resolveDocumentPageFitCollapseMargin,
  searchDocumentPageFitScale,
  type DocumentPageFitRecord,
} from './document-page-fit'
import { resolvePageFitSeed, setCachedPageFit } from './document-page-fit-cache'

type MeasuredFit = { contentKey: string; boxWidth: number; boxHeight: number; scale: number }

/** Per-page measurement of the current session, keyed by document + page. */
const measuredFits = new Map<string, MeasuredFit>()

function scaleStyle(scale: number): CSSProperties {
  return { ['--tm-doc-fit-scale' as string]: String(scale) }
}

/**
 * Keep the right pane inside the PDF page box without scrollbars.
 * 字号 comes from CSS (tied to the page width, like the PDF image); this hook
 * only picks the per-page shrink scale, synchronously before paint, so the
 * page never shows an intermediate size.
 */
export function useFitDocumentPageContent(
  enabled: boolean,
  /** Changes whenever the rendered content changes (kind, language, text). */
  contentKey: string,
  savedFit: DocumentPageFitRecord | null = null,
  onPersistFit?: (fit: DocumentPageFitRecord) => void,
  documentId: string | null = null,
  pageNumber = 0,
): { boxRef: RefObject<HTMLDivElement | null>; fitStyle: CSSProperties | undefined } {
  const boxRef = useRef<HTMLDivElement | null>(null)
  const persistRef = useRef(onPersistFit)
  persistRef.current = onPersistFit
  const cacheKey = documentId && pageNumber > 0 ? `${documentId}::${pageNumber}` : null
  const seedScale =
    (cacheKey ? measuredFits.get(cacheKey)?.scale : undefined) ??
    resolvePageFitSeed(documentId, pageNumber, savedFit)?.scale ??
    1
  const fitStyleRef = useRef<CSSProperties>(scaleStyle(seedScale))

  useLayoutEffect(() => {
    const box = boxRef.current
    if (!box) return
    const inner = box.querySelector('.tm-translation-doc-fit') as HTMLElement | null

    const apply = (scale: number) => {
      box.style.setProperty('--tm-doc-fit-scale', String(scale))
      fitStyleRef.current = scaleStyle(scale)
    }

    const pin = (scale: number) => {
      box.scrollTop = 0
      if (!inner) return
      inner.style.marginBottom = `${resolveDocumentPageFitCollapseMargin(inner.scrollHeight, scale)}px`
    }

    if (!enabled || !inner) {
      apply(1)
      if (inner) inner.style.marginBottom = '0px'
      return
    }

    let lastInnerHeight = -1

    const fit = (force: boolean) => {
      const boxWidth = box.clientWidth
      const boxHeight = box.clientHeight
      if (boxWidth < 1 || boxHeight < 1) return
      const cached = cacheKey ? measuredFits.get(cacheKey) : undefined
      if (
        !force &&
        cached &&
        cached.contentKey === contentKey &&
        Math.abs(cached.boxWidth - boxWidth) < 2 &&
        Math.abs(cached.boxHeight - boxHeight) < 2
      ) {
        apply(cached.scale)
        pin(cached.scale)
        lastInnerHeight = inner.offsetHeight
        return
      }
      const style = window.getComputedStyle(box)
      const available = resolveDocumentPageFitAvailableHeight(
        boxHeight,
        Number.parseFloat(style.paddingTop) || 0,
        Number.parseFloat(style.paddingBottom) || 0,
      )
      inner.style.marginBottom = '0px'
      const scale = searchDocumentPageFitScale((candidate) => {
        box.style.setProperty('--tm-doc-fit-scale', String(candidate))
        return inner.scrollHeight
      }, available)
      apply(scale)
      pin(scale)
      lastInnerHeight = inner.offsetHeight
      if (cacheKey) measuredFits.set(cacheKey, { contentKey, boxWidth, boxHeight, scale })
      const record: DocumentPageFitRecord = {
        fontSize: Number.parseFloat(style.fontSize) || 0,
        lineHeight: (Number.parseFloat(style.lineHeight) || 0) / (Number.parseFloat(style.fontSize) || 1),
        padding: Number.parseFloat(style.paddingTop) || 0,
        scale,
        boxWidth,
        boxHeight,
      }
      if (documentId && pageNumber > 0) setCachedPageFit(documentId, pageNumber, record)
      if (!cached || Math.abs(cached.scale - scale) >= 0.01) persistRef.current?.(record)
    }

    fit(false)

    // ResizeObserver callbacks run after layout and before paint, so a refit
    // here lands in the same frame as the resize — no visible intermediate.
    const observer = new ResizeObserver(() => {
      const cached = cacheKey ? measuredFits.get(cacheKey) : undefined
      const boxChanged =
        !cached ||
        Math.abs(cached.boxWidth - box.clientWidth) >= 2 ||
        Math.abs(cached.boxHeight - box.clientHeight) >= 2
      // Late image/font loads change content height without a new contentKey.
      const contentChanged = Math.abs(inner.offsetHeight - lastInnerHeight) >= 2
      if (boxChanged || contentChanged) fit(contentChanged)
    })
    observer.observe(box)
    observer.observe(inner)
    return () => observer.disconnect()
  }, [cacheKey, contentKey, documentId, enabled, pageNumber])

  return { boxRef, fitStyle: fitStyleRef.current }
}

export function clearMeasuredDocumentPageFits(documentId: string): void {
  const prefix = `${documentId}::`
  for (const key of [...measuredFits.keys()]) {
    if (key.startsWith(prefix)) measuredFits.delete(key)
  }
}
