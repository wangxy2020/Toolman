import { TranslationDocumentParsePagesOutputSchema, type TranslationLanguage } from '@toolman/shared'
import { cachePageState } from './document-page-cache'
import {
  applyParseResultsInChunks,
  buildOdlProgressiveParseBatches,
  invokeParsePages,
  ODL_PARSE_TIMEOUT_MS,
  resolveProgressiveBatchTimeoutMs,
  withTimeout,
} from './document-page-parse-helpers'
import type { DocumentPageRefs, DocumentPageSetters, DocumentPageState } from './document-page-types'
import {
  hasUsableParsePreviewContent,
  NO_VALID_PAGE_TEXT,
} from './translation-page-source-quality'

export async function runOdlProgressiveParse(args: {
  filePath: string
  workspaceId: string | null
  documentId: string | null
  modelId: string | null
  languages: [TranslationLanguage, TranslationLanguage]
  autoDetectSource: boolean
  generation: number
  pending: DocumentPageState[]
  refs: DocumentPageRefs
  setters: DocumentPageSetters
  commitTotalPages: (incoming: number) => void
  applyParseResults: (
    pageNumbers: number[],
    pagesData: Array<{
      pageNumber: number
      text?: string
      markdown?: string
      blocks?: import('@toolman/shared').PdfLayoutBlock[]
    }>,
    options?: { emptyAsParsing?: boolean; previewLenient?: boolean },
  ) => number[]
  /** Queue glm-ocr for pages ODL+Hybrid left empty — must not mark them exhausted first. */
  onPagesNeedOcr?: (pageNumbers: number[]) => void
}): Promise<void> {
  const {
    filePath,
    workspaceId,
    documentId,
    modelId,
    languages,
    autoDetectSource,
    generation,
    pending,
    refs,
    setters,
    commitTotalPages,
    applyParseResults,
    onPagesNeedOcr,
  } = args

  const allEmptyPages: number[] = []
  let scanDetected = false
  try {
    const total = refs.totalPagesRef.current || refs.pagesRef.current.length
    setters.setHybridBackfillRunning(true)
    const batches = buildOdlProgressiveParseBatches(total)
    let skipLocalWarm = false

    for (let batchIndex = 0; batchIndex < batches.length; batchIndex += 1) {
      if (generation !== refs.generationRef.current) return
      const { start, end } = batches[batchIndex]!
      const batchPageNumbers = Array.from(
        { length: end - start + 1 },
        (_, index) => start + index,
      )
      const batchTimeoutMs = resolveProgressiveBatchTimeoutMs(
        filePath,
        batchPageNumbers.length,
        skipLocalWarm,
      )

      const result = await withTimeout(
        invokeParsePages(filePath, start, end, workspaceId, 'opendataloader', {
          odlPreviewOnly: true,
          odlProgressiveBatch: true,
          odlSkipLocalWarm: skipLocalWarm,
          odlPreviewReset: batchIndex === 0,
          timeoutMs: batchTimeoutMs,
        }),
        batchTimeoutMs,
        'OpenDataLoader 解析超时',
      )
      if (generation !== refs.generationRef.current) return
      if (!result.ok) {
        setters.setPages((prev) => {
          const next = prev.map((page) =>
            batchPageNumbers.includes(page.pageNumber)
              ? { ...page, status: 'error' as const, error: result.error.message }
              : page,
          )
          refs.pagesRef.current = next
          return next
        })
        return
      }

      const data = TranslationDocumentParsePagesOutputSchema.parse(result.data)
      commitTotalPages(data.totalPages)
      if (data.odlScanDetected) {
        skipLocalWarm = true
        scanDetected = true
      }

      // Always paint each progressive batch as soon as it returns. Do not jump to a
      // fullDocument read after the probe: the probe already seeded a 2-page cache
      // entry, so fullDocument returned instantly with only pages 1–2, marked the
      // rest empty, and stopped the status spinner while later pages stayed blank.
      // Chunk so 10× dense OCR pages cannot freeze the renderer in one tick (stream
      // events may already have painted some pages — re-apply is idempotent).
      const emptyInBatch = await applyParseResultsInChunks(
        batchPageNumbers,
        data.pages,
        applyParseResults,
        {
          emptyAsParsing: true,
          previewLenient: true,
          shouldAbort: () => generation !== refs.generationRef.current,
        },
      )
      allEmptyPages.push(...emptyInBatch)

      // Page-range hybrid failed — fall back to one full-document Hybrid run (known good for scans).
      if (
        skipLocalWarm &&
        batchIndex > 0 &&
        emptyInBatch.length === batchPageNumbers.length
      ) {
        const remainingPages = Array.from({ length: total }, (_, index) => index + 1).filter(
          (pageNumber) => {
            const page = refs.pagesRef.current.find((item) => item.pageNumber === pageNumber)
            return page?.status === 'parsing' || page?.status === 'empty'
          },
        )
        if (remainingPages.length > 0) {
          const fullResult = await withTimeout(
            invokeParsePages(filePath, 1, total, workspaceId, 'opendataloader', {
              odlPreviewOnly: true,
              fullDocument: true,
              // Drop the progressive partial cache so fullDocument cannot return
              // only the probe pages and stop the parse UI early.
              odlPreviewReset: true,
              timeoutMs: ODL_PARSE_TIMEOUT_MS,
            }),
            ODL_PARSE_TIMEOUT_MS,
            'OpenDataLoader 解析超时',
          )
          if (generation !== refs.generationRef.current) return
          if (fullResult.ok) {
            const fullData = TranslationDocumentParsePagesOutputSchema.parse(fullResult.data)
            commitTotalPages(fullData.totalPages)
            const emptyRest = await applyParseResultsInChunks(
              remainingPages,
              fullData.pages,
              applyParseResults,
              {
                emptyAsParsing: true,
                previewLenient: true,
                shouldAbort: () => generation !== refs.generationRef.current,
              },
            )
            allEmptyPages.push(...emptyRest)
          }
          break
        }
      }
    }

    if (generation !== refs.generationRef.current) return

    const uniqueEmpty = [...new Set(allEmptyPages)]
    if (uniqueEmpty.length > 0) {
      // Update refs synchronously so finally can enqueue OCR before React commits.
      const next = refs.pagesRef.current.map((page) =>
        uniqueEmpty.includes(page.pageNumber) &&
        (page.status === 'parsing' || page.status === 'empty')
          ? {
              ...page,
              status: 'empty' as const,
              error: NO_VALID_PAGE_TEXT,
              translatedText: '',
              parsedMarkdown: '',
            }
          : page,
      )
      refs.pagesRef.current = next
      for (const pageNumber of uniqueEmpty) {
        // Do NOT mark ocrExhausted here — that blocked glm-ocr backfill for
        // scanned pages Hybrid left blank (e.g. EAR policy pp. 21–22).
        refs.ocrExhaustedRef.current.delete(pageNumber)
        if (documentId && filePath) {
          const updated = next.find((page) => page.pageNumber === pageNumber)
          if (updated) {
            cachePageState(
              documentId,
              filePath,
              modelId,
              languages,
              autoDetectSource,
              updated,
            )
          }
        }
      }
      setters.setPages(next)
    }
  } catch (error) {
    if (generation !== refs.generationRef.current) return
    const message = error instanceof Error ? error.message : 'parse failed'
    setters.setPages((prev) => {
      const next = prev.map((page) =>
        pending.some((item) => item.pageNumber === page.pageNumber)
          ? { ...page, status: 'error' as const, error: message }
          : page,
      )
      refs.pagesRef.current = next
      return next
    })
  } finally {
    if (generation === refs.generationRef.current) {
      // Clear refs before React state so queueOcrBackfill is not blocked by
      // hybridBackfillRunningRef still being true until the next effect tick.
      refs.odlWarmRunningRef.current = false
      refs.hybridBackfillRunningRef.current = false
      setters.setOdlWarmRunning(false)
      setters.setHybridBackfillRunning(false)
      // Empty pages + sparse local shells that previewLenient marked "parsed".
      // Hybrid often fails (CLI exit 2 / pages=0); without OCR those stay incomplete.
      // Scan PDFs: demote mid-density local shells to empty so queueOcrBackfill accepts them
      // once (keeps display text for restore if OCR fails).
      if (scanDetected) {
        // Only demote pages that fail the shared usable-preview gate (24 Latin /
        // 12 CJK). Do not re-empty mid-length Hybrid shells that already qualify.
        const demoted = refs.pagesRef.current.map((page) => {
          if (page.status !== 'parsed' && page.status !== 'error') return page
          if (hasUsableParsePreviewContent(page.translatedText, page.parsedMarkdown)) {
            return page
          }
          return { ...page, status: 'empty' as const, error: NO_VALID_PAGE_TEXT }
        })
        refs.pagesRef.current = demoted
        setters.setPages(demoted)
      }
      const needOcr = [
        ...new Set([
          ...allEmptyPages,
          ...refs.pagesRef.current
            .filter((page) => {
              if (page.status === 'empty') return true
              if (page.status === 'error') return true
              return (
                page.status === 'parsed' &&
                !hasUsableParsePreviewContent(page.translatedText, page.parsedMarkdown)
              )
            })
            .map((page) => page.pageNumber),
        ]),
      ].filter((pageNumber) => {
        const page = refs.pagesRef.current.find((item) => item.pageNumber === pageNumber)
        if (!page) return false
        if (page.status === 'empty' || page.status === 'error') return true
        return (
          page.status === 'parsed' &&
          !hasUsableParsePreviewContent(page.translatedText, page.parsedMarkdown)
        )
      })
      if (needOcr.length > 0) onPagesNeedOcr?.(needOcr)
    }
  }
}
