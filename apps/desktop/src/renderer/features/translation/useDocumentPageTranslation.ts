import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslate } from '../chat/useTranslate'
import { cachePageState, setCachedSourceText } from './document-page-cache'
import { useDocumentPageBootstrap } from './document-page-bootstrap'
import { useDocumentPageOcr } from './document-page-ocr'
import { useDocumentPageParsePipeline } from './document-page-parse-pipeline'
import {
  OCR_PREFETCH_AHEAD,
  resolvedPageCount,
  TRANSLATE_START_AHEAD,
} from './document-page-parse-helpers'
import {
  computeDocumentParseProgress,
  computeDocumentTranslateProgress,
} from './document-page-parse-progress'
import { useDocumentPageSourcePrefetch } from './document-page-source-prefetch'
import { useDocumentPageTranslateQueue } from './document-page-translate-queue'
import type {
  DocumentPageRefs,
  DocumentPageSetters,
  DocumentPageState,
  DocumentPageStatus,
  DocumentPageTranslationOptions,
} from './document-page-types'
import { isTranslationPageSourceInsufficient } from './translation-page-source-quality'

export type { DocumentPageStatus, DocumentPageState }

export function useDocumentPageTranslation({
  filePath,
  documentId,
  workspaceId,
  modelId,
  languages,
  autoDetectSource,
  pdfParserBackend,
  enabled,
  savedPageSnapshots,
}: DocumentPageTranslationOptions) {
  const { translate } = useTranslate()
  const [totalPages, setTotalPages] = useState(0)
  const [pages, setPages] = useState<DocumentPageState[]>([])
  const [pageAspect, setPageAspect] = useState<number | null>(null)
  const [bootstrapping, setBootstrapping] = useState(false)
  const [bootstrapError, setBootstrapError] = useState<string | null>(null)
  const [translationArmed, setTranslationArmed] = useState(false)
  const [parseArmed, setParseArmed] = useState(false)
  const [odlWarmRunning, setOdlWarmRunning] = useState(false)
  const [hybridBackfillRunning, setHybridBackfillRunning] = useState(false)

  const parseArmedRef = useRef(false)
  const translationArmedRef = useRef(false)
  const odlWarmRunningRef = useRef(false)
  const hybridBackfillRunningRef = useRef(false)
  const inFlightRef = useRef(new Set<number>())
  const translateInFlightRef = useRef(new Set<number>())
  const translatePageGenerationRef = useRef(new Map<number, number>())
  const translateQueueRef = useRef<number[]>([])
  const translateWorkerRunningRef = useRef(false)
  const ocrQueueRef = useRef<number[]>([])
  const ocrWorkerRunningRef = useRef(false)
  const ocrExhaustedRef = useRef(new Set<number>())
  const pagesRef = useRef<DocumentPageState[]>([])
  const totalPagesRef = useRef(0)
  const pageSourceLoadRef = useRef(new Map<number, Promise<void>>())
  const generationRef = useRef(0)
  const focusPageRef = useRef<number | null>(null)
  const refs = useMemo<DocumentPageRefs>(
    () => ({
      parseArmedRef,
      translationArmedRef,
      odlWarmRunningRef,
      hybridBackfillRunningRef,
      inFlightRef,
      translateInFlightRef,
      translatePageGenerationRef,
      translateQueueRef,
      translateWorkerRunningRef,
      ocrQueueRef,
      ocrWorkerRunningRef,
      ocrExhaustedRef,
      pagesRef,
      totalPagesRef,
      pageSourceLoadRef,
      generationRef,
      focusPageRef,
    }),
    [],
  )
  const translationParamsRef = useRef({ modelId, languages, autoDetectSource })
  const savedPageSnapshotsRef = useRef(savedPageSnapshots)
  const setters: DocumentPageSetters = {
    setPages,
    setParseArmed,
    setTranslationArmed,
    setOdlWarmRunning,
    setHybridBackfillRunning,
  }

  useEffect(() => {
    translationParamsRef.current = { modelId, languages, autoDetectSource }
    savedPageSnapshotsRef.current = savedPageSnapshots
  }, [autoDetectSource, languages, modelId, savedPageSnapshots])
  useEffect(() => { parseArmedRef.current = parseArmed }, [parseArmed])
  useEffect(() => { translationArmedRef.current = translationArmed }, [translationArmed])
  useEffect(() => { odlWarmRunningRef.current = odlWarmRunning }, [odlWarmRunning])
  useEffect(() => { hybridBackfillRunningRef.current = hybridBackfillRunning }, [hybridBackfillRunning])
  useEffect(() => {
    // applyParseResults / updatePage write pagesRef inside setState. A stale
    // effect from an earlier commit must not clobber a newer mid-flight ref
    // (that left progressive OCR pages painted in the ref but missing from UI).
    const refPages = pagesRef.current
    if (refPages === pages) return
    const refReady = refPages.filter(
      (page) => page.status === 'parsed' || page.status === 'done',
    ).length
    const stateReady = pages.filter(
      (page) => page.status === 'parsed' || page.status === 'done',
    ).length
    if (refPages.length >= pages.length && refReady > stateReady) return
    pagesRef.current = pages
  }, [pages])
  useEffect(() => { totalPagesRef.current = totalPages }, [totalPages])

  const updatePage = useCallback(
    (pageNumber: number, patch: Partial<DocumentPageState>) => {
      setPages((prev) => {
        const pageLimit = resolvedPageCount(refs.totalPagesRef.current, prev.length)
        const index = prev.findIndex((page) => page.pageNumber === pageNumber)
        if (index === -1 && pageLimit > 0 && pageNumber > pageLimit) return prev
        let next: DocumentPageState[]
        if (index === -1) {
          next = [
            ...prev,
            { pageNumber, sourceText: '', translatedText: '', status: 'idle', ...patch } as DocumentPageState,
          ].sort((left, right) => left.pageNumber - right.pageNumber)
        } else {
          next = prev.map((page) => (page.pageNumber === pageNumber ? { ...page, ...patch } : page))
        }
        refs.pagesRef.current = next
        const updated = next.find((page) => page.pageNumber === pageNumber)
        if (updated && documentId && filePath) {
          cachePageState(documentId, filePath, modelId, languages, autoDetectSource, updated)
        }
        return next
      })
    },
    [autoDetectSource, documentId, filePath, languages, modelId, refs],
  )

  const ensurePageSlots = useCallback((count: number) => {
    const safeCount = Math.max(1, Math.floor(count))
    const prev = refs.pagesRef.current
    if (prev.length >= safeCount) return
    // During an armed parse, new slots must stay「解析中」so progress uses the
    // real denominator (otherwise 2/2 → 100% while later batches still run).
    const fillStatus = refs.parseArmedRef.current ? ('parsing' as const) : ('idle' as const)
    const next = [...prev]
    for (let pageNumber = prev.length + 1; pageNumber <= safeCount; pageNumber += 1) {
      next.push({ pageNumber, sourceText: '', translatedText: '', status: fillStatus })
    }
    refs.pagesRef.current = next
    setPages(next)
  }, [refs])

  const commitTotalPages = useCallback(
    (incoming: number) => {
      if (incoming < 1) return
      const next = Math.max(refs.totalPagesRef.current, incoming)
      refs.totalPagesRef.current = next
      // Expand slots synchronously before the next applyParseResults setState so
      // the status bar total matches the PDF page count immediately.
      ensurePageSlots(next)
      setTotalPages((prev) => Math.max(prev, next))
    },
    [ensurePageSlots, refs],
  )

  const applyParsedSourcePage = useCallback(
    (pageNumber: number, text: string) => {
      const trimmed = text.trim()
      if (!trimmed || isTranslationPageSourceInsufficient(trimmed)) return false
      setCachedSourceText(filePath!, pageNumber, trimmed)
      const existing = refs.pagesRef.current.find((page) => page.pageNumber === pageNumber)
      if (
        existing &&
        !existing.sourceText.trim() &&
        (existing.status === 'idle' || existing.status === 'loading-source')
      ) {
        updatePage(pageNumber, { sourceText: trimmed, status: 'idle', error: undefined })
      }
      return true
    },
    [filePath, refs, updatePage],
  )

  const queueOcrBackfillRef = useRef<(pageNumber: number, priority?: boolean) => boolean>(() => false)
  const onPagesNeedOcr = useCallback((pageNumbers: number[]) => {
    for (const pageNumber of pageNumbers) {
      queueOcrBackfillRef.current(pageNumber, pageNumber === pageNumbers[0])
    }
  }, [])

  const { applyParseResults, startParse, stopParse, clearPageContents } = useDocumentPageParsePipeline({
    filePath, documentId, workspaceId, modelId, languages, autoDetectSource,
    savedPageSnapshots, refs, setters, ensurePageSlots, commitTotalPages, onPagesNeedOcr,
  })
  const { prefetchPageSources, scheduleSourcePrefetch, loadPageSource } = useDocumentPageSourcePrefetch({
    filePath, workspaceId, pdfParserBackend, enabled, refs, updatePage, applyParsedSourcePage, commitTotalPages,
  })
  const { queueOcrBackfill } = useDocumentPageOcr({
    filePath, workspaceId, enabled, refs, updatePage, commitTotalPages, applyParseResults,
  })
  queueOcrBackfillRef.current = queueOcrBackfill
  const { translatePage, startTranslation, stopTranslation } = useDocumentPageTranslateQueue({
    filePath, documentId, modelId, languages, autoDetectSource, enabled, refs, setters, updatePage,
    loadPageSource, scheduleSourcePrefetch, prefetchPageSources, translate,
  })

  useDocumentPageBootstrap({
    filePath, documentId, workspaceId, modelId, languages, autoDetectSource, pdfParserBackend,
    enabled, savedPageSnapshots, bootstrapping, refs, savedPageSnapshotsRef, translationParamsRef,
    commitTotalPages, setTotalPages, setPages, setPageAspect, setBootstrapError, setBootstrapping,
    setTranslationArmed, setParseArmed,
  })

  const focusPage = useCallback(
    (pageNumber: number) => {
      const pageLimit = resolvedPageCount(refs.totalPagesRef.current, refs.pagesRef.current.length)
      const safePage = Math.max(1, Math.min(pageLimit || pageNumber, Math.floor(pageNumber)))
      refs.focusPageRef.current = safePage
      if (parseArmed) {
        queueOcrBackfill(safePage, true)
        const prefetchEnd = Math.min(pageLimit, safePage + OCR_PREFETCH_AHEAD)
        for (let next = safePage + 1; next <= prefetchEnd; next += 1) queueOcrBackfill(next)
        return
      }
      if (translationArmed) {
        // priority=false so scroll/focus does not auto-clear a visible page error.
        translatePage(safePage, false)
        // Priority: current page + next N (IMA-style look-ahead).
        for (let ahead = 1; ahead <= TRANSLATE_START_AHEAD; ahead += 1) {
          const nextPage = safePage + ahead
          if (pageLimit > 0 && nextPage > pageLimit) break
          translatePage(nextPage, false)
        }
        // Prefetch neighbors only — never fold the focused page into a multi-page
        // ODL batch, or its translate path waits on the whole slab.
        // Keep scroll-driven prefetch tiny — large batches stall image-PDF flips.
        const aheadStart = safePage + 1
        const aheadEnd = Math.min(pageLimit, safePage + Math.max(2, TRANSLATE_START_AHEAD))
        if (aheadStart <= aheadEnd) {
          void prefetchPageSources(aheadStart, aheadEnd, refs.generationRef.current)
        }
      }
    },
    [parseArmed, prefetchPageSources, queueOcrBackfill, refs, translatePage, translationArmed],
  )

  const ensurePageReady = useCallback(
    async (pageNumber: number) => {
      if (!enabled || pageNumber < 1) return
      const pageLimit = resolvedPageCount(refs.totalPagesRef.current, refs.pagesRef.current.length)
      if (pageLimit > 0 && pageNumber > pageLimit) return
      if (parseArmed) {
        queueOcrBackfill(pageNumber)
        const prefetchEnd = Math.min(pageLimit, pageNumber + OCR_PREFETCH_AHEAD)
        for (let next = pageNumber + 1; next <= prefetchEnd; next += 1) queueOcrBackfill(next)
        return
      }
      if (!translationArmed) return
      const current = refs.pagesRef.current.find((page) => page.pageNumber === pageNumber)
      // Do not auto-retry visible errors on scroll — user must click retry.
      if (current?.status === 'error') return
      // Recover pages left as「正在翻译」after a cleared queue (not actually in-flight).
      if (
        (current?.status === 'translating' || current?.status === 'loading-source') &&
        !refs.translateInFlightRef.current.has(pageNumber) &&
        !refs.translateQueueRef.current.includes(pageNumber)
      ) {
        updatePage(pageNumber, { status: 'idle', error: undefined })
      }
      await translatePage(pageNumber)
    },
    [enabled, parseArmed, queueOcrBackfill, refs, translatePage, translationArmed, updatePage],
  )

  const translatedText = pages
    .filter((page) => page.translatedText.trim())
    .map((page) => page.translatedText.trim())
    .join('\n\n')
  const parsingActive =
    odlWarmRunning ||
    hybridBackfillRunning ||
    pages.some((page) => page.status === 'parsing') ||
    refs.inFlightRef.current.size > 0 ||
    refs.ocrWorkerRunningRef.current ||
    refs.ocrQueueRef.current.length > 0
  const translateActive = pages.some(
    (page) => page.status === 'loading-source' || page.status === 'translating',
  )
  const parseProgress = useMemo(() => {
    // commitTotalPages / applyParseResults update refs synchronously; state can
    // lag one frame behind after the probe cache paints the first batch.
    const livePages =
      refs.pagesRef.current.length >= pages.length ? refs.pagesRef.current : pages
    const knownTotalPages = Math.max(totalPages, refs.totalPagesRef.current)
    return computeDocumentParseProgress({
      pages: livePages,
      knownTotalPages,
      parseArmed,
      parsingActive,
      odlWarmRunning,
      hybridBackfillRunning,
      ocrPending:
        refs.inFlightRef.current.size > 0 ||
        refs.ocrWorkerRunningRef.current ||
        refs.ocrQueueRef.current.length > 0,
    })
  }, [
    hybridBackfillRunning,
    odlWarmRunning,
    pages,
    parseArmed,
    parsingActive,
    refs,
    totalPages,
  ])

  const translateProgress = useMemo(() => {
    const livePages =
      refs.pagesRef.current.length >= pages.length ? refs.pagesRef.current : pages
    const knownTotalPages = Math.max(totalPages, refs.totalPagesRef.current)
    return computeDocumentTranslateProgress({
      pages: livePages,
      knownTotalPages,
      translationArmed,
      translatingActive: translateActive,
    })
  }, [pages, refs, totalPages, translateActive, translationArmed])

  return {
    totalPages,
    pages,
    pageAspect,
    bootstrapping,
    bootstrapError,
    busy: bootstrapping || parsingActive || translateActive,
    parsing: parsingActive,
    translating: translateActive,
    parseProgress,
    translateProgress,
    parseArmed,
    translationArmed,
    ensurePageReady,
    focusPage,
    translatePage,
    startTranslation,
    startParse,
    stopParse,
    clearPageContents,
    stopTranslation,
    translatedText,
  }
}
