import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ForwardedRef,
  type RefObject,
} from 'react'
import type { PdfParserBackend, TranslationLanguage } from '@toolman/shared'
import {
  applyFitRecordsToSnapshots,
  buildDocumentPageSnapshots,
  mergeLiveSnapshotsWithSaved,
  pagesHaveIncompleteSnapshotBodies,
} from './document-page-snapshots'
import { estimateDocumentRowHeight, offsetToPage } from './document-page-window'
import { useDocumentPageTranslation, type DocumentPageState } from './useDocumentPageTranslation'
import { useDocumentPageWindow } from './useDocumentPageWindow'
import { useDocumentRowHeights } from './useDocumentRowHeights'
import { useDocumentScrollSettled } from './useDocumentScrollSettled'
import type { TranslationDocumentItem, TranslationDocumentPageSnapshot } from './translation-storage'
import {
  DOCUMENT_PAGE_ZOOM_DEFAULT,
  isPdfPath,
  measurePaneWidth,
  type PageDisplayBox,
  type TranslationDocumentWorkspaceHandle,
} from './translation-document-workspace-types'

type Options = {
  workspaceId: string | null
  modelId: string | null
  activeDocument: TranslationDocumentItem | null
  languages: [TranslationLanguage, TranslationLanguage]
  autoDetectSource: boolean
  pdfParserBackend: PdfParserBackend
  onTargetTextChange: (text: string) => void
  onSourceTextChange: (text: string) => void
  onBusyChange: (busy: boolean) => void
  onParsingChange?: (parsing: boolean) => void
  onParseProgressChange?: (progress: { completed: number; total: number; percent: number } | null) => void
  onTranslateProgressChange?: (progress: { completed: number; total: number; percent: number } | null) => void
  onPageSnapshotsChange?: (snapshots: TranslationDocumentPageSnapshot[]) => void
  onErrorChange: (message: string | null) => void
  onPageMetaChange?: (meta: { totalPages: number; currentPage: number }) => void
  pageZoom?: number
  onRegisterActions?: (actions: TranslationDocumentWorkspaceHandle | null) => void
  ref: ForwardedRef<TranslationDocumentWorkspaceHandle>
}

export function useTranslationDocumentWorkspace(options: Options) {
  const {
    workspaceId,
    modelId,
    activeDocument,
    languages,
    autoDetectSource,
    pdfParserBackend,
    onTargetTextChange,
    onSourceTextChange,
    onBusyChange,
    onParsingChange,
    onParseProgressChange,
    onTranslateProgressChange,
    onPageSnapshotsChange,
    onErrorChange,
    onPageMetaChange,
    onRegisterActions,
    pageZoom = DOCUMENT_PAGE_ZOOM_DEFAULT,
    ref,
  } = options

  const scrollRef = useRef<HTMLDivElement | null>(null)
  const widthRef = useRef(0)
  const resizeTimerRef = useRef<number | null>(null)
  const [pageBox, setPageBox] = useState<PageDisplayBox>({ width: 0 })
  const pendingTranslateRef = useRef(false)
  const pendingParseRef = useRef(false)
  const bootstrappingRef = useRef(false)
  const modelIdRef = useRef(modelId)
  const pagesRef = useRef<DocumentPageState[]>([])
  const savedSnapshotsRef = useRef(activeDocument?.pageSnapshots)
  savedSnapshotsRef.current = activeDocument?.pageSnapshots

  const {
    totalPages,
    pages,
    pageAspect,
    bootstrapping,
    bootstrapError,
    parsing,
    translating,
    parseArmed,
    translationArmed,
    parseProgress,
    translateProgress,
    ensurePageReady,
    startTranslation,
    startParse,
    stopParse,
    clearPageContents,
    stopTranslation,
    focusPage,
    translatePage,
    translatedText,
  } = useDocumentPageTranslation({
    filePath: activeDocument?.filePath ?? null,
    documentId: activeDocument?.id ?? null,
    workspaceId,
    modelId,
    languages,
    autoDetectSource,
    pdfParserBackend,
    enabled: Boolean(activeDocument),
    savedPageSnapshots: activeDocument?.pageSnapshots,
  })

  pagesRef.current = pages

  const collectPageSnapshots = useCallback(
    () =>
      applyFitRecordsToSnapshots(
        mergeLiveSnapshotsWithSaved(buildDocumentPageSnapshots(pagesRef.current), savedSnapshotsRef.current),
        activeDocument?.id ?? null,
      ),
    [activeDocument?.id],
  )

  useEffect(() => {
    // Debounce live snapshot sync so parse/translate page ticks do not rebuild
    // snapshot payloads on every status transition while the user is flipping pages.
    const timer = window.setTimeout(() => {
      onPageSnapshotsChange?.(collectPageSnapshots())
    }, 180)
    return () => window.clearTimeout(timer)
  }, [collectPageSnapshots, onPageSnapshotsChange, pages])

  const resolvedTotalPages = Math.max(totalPages, pages.length)
  const fallbackRowHeight = estimateDocumentRowHeight(pageBox.width, pageAspect)
  const { getRowHeight, reportHeight, version } = useDocumentRowHeights(
    activeDocument?.id ?? null,
    fallbackRowHeight,
    isPdfPath(activeDocument?.filePath ?? ''),
  )
  // PDF and text docs share the centered ±overscan window — avoid 10-page PDF batches
  // that remount and re-paint whole slabs at page boundaries. Overscan keeps neighbors
  // mounted so flips reuse painted canvases and parsed bodies instead of blank-reloading.
  const windowEnabled = Boolean(activeDocument) && !bootstrapping
  const { currentPage, startPage, endPage } = useDocumentPageWindow(
    scrollRef,
    windowEnabled,
    resolvedTotalPages,
    getRowHeight,
    version,
    fallbackRowHeight,
  )
  const scrollSettled = useDocumentScrollSettled(scrollRef, windowEnabled)

  const scrollToPage = useCallback(
    (pageNumber: number) => {
      const root = scrollRef.current
      if (!root) return
      const safePage = Math.max(1, Math.min(resolvedTotalPages || 1, Math.floor(pageNumber)))
      root.scrollTo({ top: offsetToPage(safePage, getRowHeight), behavior: 'smooth' })
      focusPage(safePage)
    },
    [focusPage, getRowHeight, resolvedTotalPages],
  )

  const startTranslationRef = useRef(startTranslation)
  const startParseRef = useRef(startParse)
  const stopTranslationRef = useRef(stopTranslation)
  const stopParseRef = useRef(stopParse)
  const clearPageContentsRef = useRef(clearPageContents)
  startTranslationRef.current = startTranslation
  startParseRef.current = startParse
  stopTranslationRef.current = stopTranslation
  stopParseRef.current = stopParse
  clearPageContentsRef.current = clearPageContents
  bootstrappingRef.current = bootstrapping
  modelIdRef.current = modelId

  const runClearPageContents = useCallback(() => {
    // Drop saved snapshot merge source first so the next pages effect cannot
    // rehydrate cleared bodies from the previous autosave.
    savedSnapshotsRef.current = []
    clearPageContentsRef.current()
  }, [])

  const runStartTranslation = useCallback(() => {
    if (!modelIdRef.current) return false
    if (bootstrappingRef.current) {
      pendingTranslateRef.current = true
      pendingParseRef.current = false
      return true
    }
    return startTranslationRef.current() !== false
  }, [])

  const runStartParse = useCallback(() => {
    if (bootstrappingRef.current) {
      pendingParseRef.current = true
      pendingTranslateRef.current = false
      return true
    }
    return startParseRef.current() !== false
  }, [])

  useEffect(() => {
    if (bootstrapping) return
    if (pendingParseRef.current) {
      pendingParseRef.current = false
      startParseRef.current()
      return
    }
    if (!modelId) return
    if (pendingTranslateRef.current) {
      pendingTranslateRef.current = false
      startTranslationRef.current()
    }
  }, [bootstrapping, modelId])

  useImperativeHandle(
    ref,
    () => ({
      scrollToPage,
      startTranslation: runStartTranslation,
      startParse: runStartParse,
      stopTranslation: () => stopTranslationRef.current(),
      stopParse: () => stopParseRef.current(),
      clearPageContents: runClearPageContents,
      getPageSnapshots: collectPageSnapshots,
    }),
    [collectPageSnapshots, runClearPageContents, runStartParse, runStartTranslation, scrollToPage],
  )

  useEffect(() => {
    const actions: TranslationDocumentWorkspaceHandle = {
      scrollToPage,
      startTranslation: runStartTranslation,
      startParse: runStartParse,
      stopTranslation: () => stopTranslationRef.current(),
      stopParse: () => stopParseRef.current(),
      clearPageContents: runClearPageContents,
      getPageSnapshots: collectPageSnapshots,
    }
    onRegisterActions?.(actions)
    return () => onRegisterActions?.(null)
  }, [
    collectPageSnapshots,
    onRegisterActions,
    runClearPageContents,
    runStartParse,
    runStartTranslation,
    scrollToPage,
  ])

  useEffect(() => {
    const timer = window.setTimeout(() => {
      onPageMetaChange?.({ totalPages: resolvedTotalPages, currentPage })
    }, 80)
    return () => window.clearTimeout(timer)
  }, [currentPage, onPageMetaChange, resolvedTotalPages])

  useEffect(() => {
    onTargetTextChange(translatedText)
  }, [onTargetTextChange, translatedText])

  useEffect(() => {
    if (pagesHaveIncompleteSnapshotBodies(pages, savedSnapshotsRef.current)) return
    const sourceText = pages
      .filter((page) => page.sourceText.trim())
      .map((page) => page.sourceText.trim())
      .join('\n\n')
    const timer = window.setTimeout(() => {
      onSourceTextChange(sourceText)
    }, 400)
    return () => window.clearTimeout(timer)
  }, [onSourceTextChange, pages])

  useEffect(() => {
    onBusyChange(translating)
  }, [onBusyChange, translating])

  useEffect(() => {
    onParsingChange?.(parsing)
  }, [onParsingChange, parsing])

  useEffect(() => {
    onParseProgressChange?.(parseProgress)
  }, [onParseProgressChange, parseProgress])

  useEffect(() => {
    onTranslateProgressChange?.(translateProgress)
  }, [onTranslateProgressChange, translateProgress])

  useEffect(() => {
    return () => {
      onBusyChange(false)
      onTranslateProgressChange?.(null)
    }
  }, [onBusyChange, onTranslateProgressChange])

  useEffect(() => {
    onErrorChange(bootstrapError)
  }, [bootstrapError, onErrorChange])

  useLayoutEffect(() => {
    const root = scrollRef.current
    if (!root) return

    const commitWidth = () => {
      const raw = root.clientWidth || root.getBoundingClientRect().width
      const next = measurePaneWidth(raw > 0 ? raw : 800, pageZoom)
      if (widthRef.current >= 160 && Math.abs(next.width - widthRef.current) < 64) return
      widthRef.current = next.width
      setPageBox(next)
    }

    commitWidth()

    const observer = new ResizeObserver(() => {
      if (resizeTimerRef.current !== null) {
        window.clearTimeout(resizeTimerRef.current)
      }
      resizeTimerRef.current = window.setTimeout(() => {
        resizeTimerRef.current = null
        commitWidth()
      }, 120)
    })
    observer.observe(root)

    return () => {
      observer.disconnect()
      if (resizeTimerRef.current !== null) {
        window.clearTimeout(resizeTimerRef.current)
        resizeTimerRef.current = null
      }
    }
  }, [activeDocument?.id, pageZoom])

  const handleEnsurePage = useCallback(
    (pageNumber: number) => {
      void ensurePageReady(pageNumber)
    },
    [ensurePageReady],
  )

  const handleRetryTranslate = useCallback(
    (pageNumber: number) => {
      translatePage(pageNumber, true)
    },
    [translatePage],
  )

  return {
    scrollRef: scrollRef as RefObject<HTMLDivElement | null>,
    pageBox,
    pages,
    pageAspect,
    bootstrapping,
    bootstrapError,
    parseArmed,
    translationArmed,
    resolvedTotalPages,
    currentPage,
    startPage,
    endPage,
    scrollSettled,
    getRowHeight,
    reportHeight,
    handleEnsurePage,
    handleRetryTranslate,
  }
}
