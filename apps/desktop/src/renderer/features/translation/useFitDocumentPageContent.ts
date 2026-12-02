import { useLayoutEffect, useRef, type CSSProperties, type RefObject } from 'react'
import {
  DOCUMENT_PAGE_FIT_PROSE_CAPS,
  applyDocumentPageFitVars,
  canReuseDocumentPageFit,
  documentPageFitReset,
  isNegligibleDocumentFitBoxChange,
  isSameDocumentPageFit,
  resolveDocumentPageFit,
  resolveDocumentPageFitCapsForWidth,
  resolveDocumentPageFitScale,
  resolveDocumentPageFitWidthBucket,
  scaleDocumentPageFitForBox,
  shouldRemeasureDocumentPageFitForWidth,
  tightenDocumentPageFit,
  type DocumentPageFitCaps,
  type DocumentPageFitRecord,
} from './document-page-fit'
import { resolvePageFitSeed, setCachedPageFit } from './document-page-fit-cache'
import {
  getSharedDocumentPageFit,
  reportDocumentPageNaturalFit,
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

function round1(value: number): number {
  return Math.round(value * 10) / 10
}

function readAvailableHeight(box: HTMLElement, boxHeight: number): number {
  const style = window.getComputedStyle(box)
  const padY =
    (Number.parseFloat(style.paddingTop) || 0) + (Number.parseFloat(style.paddingBottom) || 0)
  return Math.max(1, boxHeight - padY)
}

function readContentHeight(box: HTMLElement, inner: HTMLElement | null): number {
  const previous = box.style.overflow
  box.style.overflow = 'visible'
  const height = Math.max(inner?.scrollHeight ?? 0, box.scrollHeight)
  box.style.overflow = previous
  return height
}

function withBox(
  style: { fontSize: number; lineHeight: number; padding: number; scale: number },
  boxWidth: number,
  boxHeight: number,
): DocumentPageFitRecord {
  return { ...style, boxWidth, boxHeight }
}

/** Keep the right pane at the PDF page height; shrink 字号 to fontMin, then scroll if needed. */
export function useFitDocumentPageContent(
  enabled: boolean,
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
  const seedFit =
    resolvePageFitSeed(documentId, pageNumber, savedFit) ?? savedFit ?? null
  const measuredFitRef = useRef<DocumentPageFitRecord | null>(seedFit)
  const measuringRef = useRef(false)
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
      if (persist && (!previous || !isSameDocumentPageFit(previous, next))) {
        persistRef.current?.(next)
      }
    }

    const freezeAppliedFit = () => {
      // Mid-scroll / neighbor rows: keep the last applied type frozen.
      const base =
        measuredFitRef.current ??
        resolvePageFitSeed(documentId, pageNumber, savedFitRef.current)
      if (base) {
        applyDocumentPageFitVars(box, base)
        measuredFitRef.current = base
      }
    }

    if (!enabled) {
      freezeAppliedFit()
      return () => {
        cancelled = true
      }
    }

    let frame = 0
    // Seed from session cache / disk only when we have no measurement yet.
    if (!measuredFitRef.current) {
      measuredFitRef.current = resolvePageFitSeed(
        documentId,
        pageNumber,
        savedFitRef.current,
      )
    }

    const applyMeasured = (
      natural: { fontSize: number; lineHeight: number; padding: number; scale: number },
      boxWidth: number,
      boxHeight: number,
    ) => {
      if (documentId && pageNumber > 0) {
        // Contribute to the document median for future first paints only —
        // do not live-update this page when neighbors report denser fits.
        reportDocumentPageNaturalFit({
          documentId,
          pageNumber,
          kind: fitKind,
          fontSize: natural.fontSize,
          caps,
        })
      }
      commit(withBox(natural, boxWidth, boxHeight))
    }

    const measure = () => {
      if (cancelled) return
      const boxHeight = box.clientHeight
      const boxWidth = box.clientWidth
      if (boxHeight < 1 || boxWidth < 1) return

      const previousBucket = measuredFitRef.current
        ? resolveDocumentPageFitWidthBucket(measuredFitRef.current.boxWidth)
        : null
      // Two-bucket caps: default window vs maximized (no continuous width steps).
      const widthCaps = resolveDocumentPageFitCapsForWidth(boxWidth, caps, previousBucket)
      measuringRef.current = true
      const inner = box.firstElementChild as HTMLElement | null
      const availableHeight = readAvailableHeight(box, boxHeight)
      // Start from previous size — resetting to fontMax every pass caused
      // visible 字号 jitter (large → small).
      const previous = measuredFitRef.current
      const shared = documentId ? getSharedDocumentPageFit(documentId, fitKind) : null
      const start = previous
        ? {
            fontSize: Math.max(
              widthCaps.fontMin,
              Math.min(widthCaps.fontMax, round1(previous.fontSize)),
            ),
            lineHeight: previous.lineHeight,
            padding: Math.max(
              widthCaps.padMin,
              Math.min(widthCaps.padMax, Math.round(previous.padding)),
            ),
          }
        : shared
          ? {
              fontSize: Math.max(
                widthCaps.fontMin,
                Math.min(widthCaps.fontMax, shared.fontSize),
              ),
              lineHeight: shared.lineHeight,
              padding: Math.max(widthCaps.padMin, Math.min(widthCaps.padMax, shared.padding)),
            }
          : documentPageFitReset(widthCaps)
      applyDocumentPageFitVars(box, { ...start, scale: 1 })
      let nextType = { ...start }
      const height = readContentHeight(box, inner)
      if (height > availableHeight + 1) {
        // Cold start only may derive from fontMax. With a previous/shared size,
        // only tighten downward — resolveDocumentPageFit restarts from fontMax
        // and caused a visible up→down flash after maximize.
        if (!previous) {
          nextType = resolveDocumentPageFit(height, availableHeight, widthCaps)
          applyDocumentPageFitVars(box, { ...nextType, scale: 1 })
        }
        for (let step = 0; step < 4; step += 1) {
          const fittedHeight = readContentHeight(box, inner)
          if (fittedHeight <= availableHeight + 1) break
          const tighter = tightenDocumentPageFit(
            nextType,
            fittedHeight,
            availableHeight,
            widthCaps,
          )
          if (
            tighter.fontSize === nextType.fontSize &&
            tighter.lineHeight === nextType.lineHeight &&
            tighter.padding === nextType.padding
          ) {
            break
          }
          nextType = tighter
          applyDocumentPageFitVars(box, { ...nextType, scale: 1 })
        }
      }

      let scale = 1
      const overflowHeight = readContentHeight(box, inner)
      if (overflowHeight > availableHeight + 1) {
        scale = resolveDocumentPageFitScale(overflowHeight, availableHeight)
      }
      measuringRef.current = false
      applyMeasured({ ...nextType, scale }, boxWidth, boxHeight)
    }

    const start = () => {
      const boxWidth = box.clientWidth
      const boxHeight = box.clientHeight
      if (boxHeight < 1 || boxWidth < 1) {
        frame = window.requestAnimationFrame(measure)
        return
      }
      const reusable =
        measuredFitRef.current ??
        resolvePageFitSeed(documentId, pageNumber, savedFitRef.current)
      if (reusable && canReuseDocumentPageFit(reusable, boxWidth, boxHeight, caps)) {
        if (documentId && pageNumber > 0) {
          reportDocumentPageNaturalFit({
            documentId,
            pageNumber,
            kind: fitKind,
            fontSize: reusable.fontSize,
            caps,
          })
        }
        // Reuse the page's own fit — do not pull toward a live shared median
        // (that rewritten 字号 after every scroll settle).
        commit(withBox(reusable, boxWidth, boxHeight), Boolean(measuredFitRef.current))
        return
      }
      // Cross default↔maximized: one-shot remap, then tighten only if still tall.
      if (
        reusable &&
        shouldRemeasureDocumentPageFitForWidth(reusable.boxWidth, boxWidth)
      ) {
        const remapped = {
          ...reusable,
          ...scaleDocumentPageFitForBox(reusable, boxWidth, boxHeight, caps),
          boxWidth,
          boxHeight,
        }
        measuredFitRef.current = remapped
        applyDocumentPageFitVars(box, remapped)
      }
      measure()
    }

    if (deferMeasure) {
      frame = window.requestAnimationFrame(start)
    } else {
      start()
    }

    const observer = new ResizeObserver(() => {
      if (cancelled || measuringRef.current) return
      const boxWidth = box.clientWidth
      const boxHeight = box.clientHeight
      if (boxHeight < 1 || boxWidth < 1) return
      const measured = measuredFitRef.current
      if (!measured || measured.boxHeight < 1) {
        measure()
        return
      }
      if (isNegligibleDocumentFitBoxChange(measured, boxWidth, boxHeight)) return
      // Only default ↔ maximized crosses remapping 字号.
      if (shouldRemeasureDocumentPageFitForWidth(measured.boxWidth, boxWidth)) {
        const remapped = {
          ...measured,
          ...scaleDocumentPageFitForBox(measured, boxWidth, boxHeight, caps),
          boxWidth,
          boxHeight,
        }
        measuredFitRef.current = remapped
        applyDocumentPageFitVars(box, remapped)
        measure()
        return
      }
      const scaled = scaleDocumentPageFitForBox(measured, boxWidth, boxHeight, caps)
      measuredFitRef.current = { ...measured, ...scaled, boxWidth, boxHeight }
      applyDocumentPageFitVars(box, measuredFitRef.current)
    })
    observer.observe(box)

    return () => {
      cancelled = true
      if (frame) window.cancelAnimationFrame(frame)
      observer.disconnect()
    }
  }, [caps, contentKey, deferMeasure, documentId, enabled, fitKind, pageNumber])

  return { boxRef, fitStyle: fitStyleRef.current }
}
