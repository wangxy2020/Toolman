import { useLayoutEffect, useRef, type CSSProperties, type RefObject } from 'react'
import {
  DOCUMENT_FIT_SCALE_MIN,
  DOCUMENT_PAGE_FIT_PROSE_CAPS,
  applyDocumentPageFitVars,
  canReuseDocumentPageFit,
  isNegligibleDocumentFitBoxChange,
  isSameDocumentPageFit,
  resolveDocumentPageFitAvailableHeight,
  resolveDocumentPageFitCollapseMargin,
  resolveDocumentPageFitScale,
  resolveDocumentPageFitWidthBucket,
  resolveDocumentPageLockedFit,
  shouldRemeasureDocumentPageFitForWidth,
  type DocumentPageFitCaps,
  type DocumentPageFitRecord,
} from './document-page-fit'
import { resolvePageFitSeed, setCachedPageFit } from './document-page-fit-cache'
import {
  getLastWindowLockedDocumentFit,
  getSharedDocumentPageFit,
  getWindowLockedDocumentFit,
  reportDocumentPageNaturalFit,
  setWindowLockedDocumentFit,
  type DocumentFitKind,
} from './document-page-fit-shared'

function fitRecordToCssVars(fit: DocumentPageFitRecord): CSSProperties {
  return {
    ['--tm-doc-fit-font' as string]: `${fit.fontSize}px`,
    ['--tm-doc-fit-lead' as string]: String(fit.lineHeight),
    ['--tm-doc-fit-pad' as string]: `${fit.padding}px`,
    ['--tm-doc-fit-scale' as string]: String(fit.scale),
  }
}

/** Keep the right pane at the PDF page height; 字号 locked to the window bucket. */
export function useFitDocumentPageContent(
  enabled: boolean,
  /** Stable identity (fit kind / mode) — must not include page text length. */
  contentKey: string,
  savedFit: DocumentPageFitRecord | null = null,
  onPersistFit?: (fit: DocumentPageFitRecord) => void,
  caps: DocumentPageFitCaps = DOCUMENT_PAGE_FIT_PROSE_CAPS,
  deferMeasure = false,
  documentId: string | null = null,
  pageNumber = 0,
  fitKind: DocumentFitKind = 'prose',
): { boxRef: RefObject<HTMLDivElement | null>; fitStyle: CSSProperties | undefined } {
  const boxRef = useRef<HTMLDivElement | null>(null)
  const persistRef = useRef(onPersistFit)
  persistRef.current = onPersistFit
  const savedFitRef = useRef(savedFit)
  savedFitRef.current = savedFit
  // contentKey is intentionally unused for remasure — kept for call-site API stability.
  void contentKey
  const seedFit =
    getLastWindowLockedDocumentFit(documentId, fitKind) ??
    resolvePageFitSeed(documentId, pageNumber, savedFit) ??
    savedFit ??
    null
  const measuredFitRef = useRef<DocumentPageFitRecord | null>(seedFit)
  // First paint uses the session/Markdown seed so remounts do not flash the CSS default.
  const fitStyleRef = useRef<CSSProperties | undefined>(
    seedFit ? fitRecordToCssVars(seedFit) : undefined,
  )

  useLayoutEffect(() => {
    const box = boxRef.current
    if (!box) return

    let cancelled = false

    const commit = (next: DocumentPageFitRecord, persist = true) => {
      applyDocumentPageFitVars(box, next)
      fitStyleRef.current = fitRecordToCssVars(next)
      const previous = measuredFitRef.current
      measuredFitRef.current = next
      if (documentId && pageNumber > 0) {
        setCachedPageFit(documentId, pageNumber, next)
      }
      if (documentId) {
        setWindowLockedDocumentFit(documentId, fitKind, next)
      }
      if (documentId && pageNumber > 0) {
        reportDocumentPageNaturalFit({
          documentId,
          pageNumber,
          kind: fitKind,
          fontSize: next.fontSize,
          caps,
        })
      }
      if (persist && (!previous || !isSameDocumentPageFit(previous, next))) {
        persistRef.current?.(next)
      }
    }

    const pinFitToTop = (scale: number) => {
      const inner = box.querySelector('.tm-translation-doc-fit') as HTMLElement | null
      box.scrollTop = 0
      if (!inner) return
      inner.style.marginBottom = `${resolveDocumentPageFitCollapseMargin(inner.scrollHeight, scale)}px`
    }

    const previousBucketFor = () => {
      const measured = measuredFitRef.current
      return measured && measured.boxWidth > 0
        ? resolveDocumentPageFitWidthBucket(measured.boxWidth)
        : null
    }

    const applyExistingLock = (
      boxWidth: number,
      boxHeight: number,
      persist = false,
    ): boolean => {
      if (!documentId) return false
      const lock = getWindowLockedDocumentFit(
        documentId,
        fitKind,
        boxWidth,
        previousBucketFor(),
      )
      if (!lock) return false
      const applied: DocumentPageFitRecord = { ...lock, boxWidth, boxHeight }
      applyDocumentPageFitVars(box, applied)
      measuredFitRef.current = applied
      fitStyleRef.current = fitRecordToCssVars(applied)
      if (pageNumber > 0) setCachedPageFit(documentId, pageNumber, applied)
      pinFitToTop(applied.scale)
      if (persist) persistRef.current?.(applied)
      return true
    }

    const freezeAppliedFit = () => {
      if (box.clientWidth > 0 && applyExistingLock(box.clientWidth, box.clientHeight)) {
        return
      }
      const base =
        measuredFitRef.current ??
        resolvePageFitSeed(documentId, pageNumber, savedFitRef.current) ??
        (documentId ? getSharedDocumentPageFit(documentId, fitKind) : null)
      if (!base) return
      if ('boxWidth' in base && typeof base.boxWidth === 'number' && base.boxWidth > 0) {
        applyDocumentPageFitVars(box, base)
        measuredFitRef.current = base as DocumentPageFitRecord
        pinFitToTop(base.scale)
        return
      }
      const boxWidth = box.clientWidth
      const boxHeight = box.clientHeight
      if (boxWidth < 1 || boxHeight < 1) return
      const locked = resolveDocumentPageLockedFit(boxWidth, boxHeight, caps, null)
      applyDocumentPageFitVars(box, locked)
      measuredFitRef.current = locked
      pinFitToTop(locked.scale)
    }

    if (!enabled) {
      freezeAppliedFit()
      return () => {
        cancelled = true
      }
    }

    let frame = 0
    if (!measuredFitRef.current) {
      measuredFitRef.current = resolvePageFitSeed(
        documentId,
        pageNumber,
        savedFitRef.current,
      )
    }

    const readAvailableHeight = (boxHeight: number): number => {
      const style = window.getComputedStyle(box)
      return resolveDocumentPageFitAvailableHeight(
        boxHeight,
        Number.parseFloat(style.paddingTop) || 0,
        Number.parseFloat(style.paddingBottom) || 0,
      )
    }

    const measureOverflowScale = (availableHeight: number): number => {
      const inner = box.querySelector('.tm-translation-doc-fit') as HTMLElement | null
      const contentHeight = inner?.scrollHeight ?? box.scrollHeight
      return resolveDocumentPageFitScale(contentHeight, availableHeight)
    }

    const resolveScaleForLocked = (
      locked: DocumentPageFitRecord,
      availableHeight: number,
    ): number => {
      // Pass 1 at scale=1 (caller already applied). Pass 2 after width expands with
      // the candidate scale — content shortens, so raise scale to avoid over-shrink.
      const first = Math.max(measureOverflowScale(availableHeight), DOCUMENT_FIT_SCALE_MIN)
      if (first >= 0.999) return 1
      applyDocumentPageFitVars(box, { ...locked, scale: first })
      const second = Math.max(measureOverflowScale(availableHeight), first)
      return Math.min(1, second)
    }

    const measureAndLock = (boxWidth: number, boxHeight: number) => {
      const previous = measuredFitRef.current
      const seed =
        previous ??
        getWindowLockedDocumentFit(documentId, fitKind, boxWidth, previousBucketFor()) ??
        resolvePageFitSeed(documentId, pageNumber, savedFitRef.current)
      const previousWidth = seed?.boxWidth ?? previous?.boxWidth ?? null
      const locked = resolveDocumentPageLockedFit(boxWidth, boxHeight, caps, previousWidth)
      const availableHeight = readAvailableHeight(boxHeight)
      const canReuse = Boolean(seed && canReuseDocumentPageFit(seed, boxWidth, boxHeight, caps))

      // Locked 字号 first (scale=1), then overflow scale for this window bucket.
      applyDocumentPageFitVars(box, { ...locked, scale: 1 })
      const scale = resolveScaleForLocked(locked, availableHeight)
      commit({ ...locked, scale }, canReuse ? Boolean(previous) : true)
      pinFitToTop(scale)
    }

    const applyLockedForBox = (boxWidth: number, boxHeight: number) => {
      // Same window bucket → reuse locked 字号/scale. Never remasure on page flip.
      if (applyExistingLock(boxWidth, boxHeight)) return
      measureAndLock(boxWidth, boxHeight)
    }

    const start = () => {
      const boxWidth = box.clientWidth
      const boxHeight = box.clientHeight
      if (boxHeight < 1 || boxWidth < 1) {
        frame = window.requestAnimationFrame(start)
        return
      }
      if (applyExistingLock(boxWidth, boxHeight)) return
      // Two frames: first paints locked type, second refines overflow scale once
      // for this window bucket. Later page flips hit applyExistingLock above.
      measureAndLock(boxWidth, boxHeight)
      frame = window.requestAnimationFrame(() => {
        if (cancelled) return
        const width = box.clientWidth
        const height = box.clientHeight
        if (width < 1 || height < 1) return
        measureAndLock(width, height)
      })
    }

    if (deferMeasure) {
      frame = window.requestAnimationFrame(start)
    } else {
      start()
    }

    const onBoxGeometryChange = () => {
      if (cancelled) return
      const boxWidth = box.clientWidth
      const boxHeight = box.clientHeight
      if (boxHeight < 1 || boxWidth < 1) return
      const measured = measuredFitRef.current
      if (!measured || measured.boxWidth < 1) {
        applyLockedForBox(boxWidth, boxHeight)
        return
      }
      if (isNegligibleDocumentFitBoxChange(measured, boxWidth, boxHeight)) return
      // Only default ↔ maximized remaps 字号; height-only / page flips keep type.
      if (shouldRemeasureDocumentPageFitForWidth(measured.boxWidth, boxWidth)) {
        // New bucket: prefer an existing lock for that bucket, else measure once.
        if (!applyExistingLock(boxWidth, boxHeight, true)) {
          measureAndLock(boxWidth, boxHeight)
        }
        return
      }
      measuredFitRef.current = { ...measured, boxWidth, boxHeight }
      applyDocumentPageFitVars(box, measuredFitRef.current)
      pinFitToTop(measuredFitRef.current.scale)
    }

    const observer = new ResizeObserver(onBoxGeometryChange)
    observer.observe(box)
    window.addEventListener('resize', onBoxGeometryChange)

    return () => {
      cancelled = true
      if (frame) window.cancelAnimationFrame(frame)
      observer.disconnect()
      window.removeEventListener('resize', onBoxGeometryChange)
    }
    // pageNumber / contentKey omitted on purpose — flips must not remasure 字号.
  }, [caps, deferMeasure, documentId, enabled, fitKind, pageNumber])

  return { boxRef, fitStyle: fitStyleRef.current }
}
