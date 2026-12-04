import { pickLongestUsableOdlBody, resolveOdlPageContent, type PdfPageText } from '@toolman/knowledge'
import type { DocumentParseResult } from '@toolman/opendataloader'
import { resolveOdlHybridSettings, resolvePdfParserBackend } from './runtime-app-settings.service'
import type { OdlPreviewParseMeta, PdfDocumentParseRequest } from './document-parser.service'
import { emptyOdlResult, parseOdlWithOptionalHybridRetry, runOdlHybridParseWithFallback } from './document-parser-ingest'
import { backfillOdlPreviewPages } from './document-parser-chat'
import {
  enrichPagesWithNativePdfLayout,
  enrichPagesWithOcrLayout,
} from './document-parser-native-layout'
import {
  htmlToPlainText,
  mergeForcedOcrPages,
  odlPageBodyNeedsOcrUpgrade,
  odlPageBodyPreviewable,
} from './document-parser-translation'
import { logStructured } from './structured-log.service'
import { broadcastTranslationParsePage } from './translation-document-parse-broadcast'
import {
  getPdfMetadata,
  isHybridServerAvailable,
  mergeOdlPreviewBatchIntoCache,
  normalizeOdlDocumentChannels,
  odlPreviewDocumentCache,
  odlPreviewDocumentInflight,
  odlPreviewDocumentKey,
  odlPreviewScanDetected,
  parseOdlFullDocument,
  renormalizeOdlPageRangeResult,
  resolveOdlPreviewParseTimeoutMs,
  resolvePdfTotalPages,
  sliceOdlDocumentResult,
} from './document-parser-odl-cache'

export function resolveOdlPreviewPageContent(
  pageNumber: number,
  odl: DocumentParseResult,
  startPage: number,
  endPage: number,
) {
  const resolved = resolveOdlPageContent(pageNumber, odl)
  if (resolved.text.trim()) return resolved
  const row = odl.pages.find((page) => page.pageNumber === pageNumber)
  const rowBody = row?.markdown?.trim() || row?.text?.trim() || ''
  if (rowBody) {
    return { ...resolved, text: rowBody, markdown: row?.markdown?.trim() || rowBody }
  }
  if (startPage === endPage && pageNumber === startPage) {
    const blob = pickLongestUsableOdlBody(odl.plainText, odl.markdown)
    if (blob) return { ...resolved, text: blob, markdown: blob, isBlankOrNoise: false }
  }
  return resolved
}

/** Skip OCR backfill only when anomaly interceptor intentionally cleared known noise. */
function shouldSkipOdlPreviewBackfill(resolved: {
  isBlankOrNoise?: boolean
  anomalyReasons?: string[]
}): boolean {
  return Boolean(resolved.isBlankOrNoise && (resolved.anomalyReasons?.length ?? 0) > 0)
}

type HybridBackfillAttempt =
  | { kind: 'ok'; result: DocumentParseResult }
  | { kind: 'unreachable'; url: string }
  | { kind: 'disabled' }

/** Full-document ODL via hybrid server — produces markdown for scanned PDFs when the server is up. */
async function tryHybridOdlDocumentBackfill(
  request: PdfDocumentParseRequest,
  timeoutMs: number,
): Promise<HybridBackfillAttempt> {
  const hybridSettings = resolveOdlHybridSettings()
  if (!hybridSettings.enabled) return { kind: 'disabled' }
  const url = hybridSettings.url.trim()
  if (!(await isHybridServerAvailable(url))) return { kind: 'unreachable', url }
  const hybrid = await runOdlHybridParseWithFallback(
    { filePath: request.filePath, profile: 'translation' },
    timeoutMs,
    hybridSettings,
  )
  if (!hybrid) return { kind: 'disabled' }
  odlPreviewDocumentCache.set(odlPreviewDocumentKey(request.filePath), hybrid)
  return { kind: 'ok', result: hybrid }
}

function buildOdlPreviewPagesFromDocument(
  odl: DocumentParseResult,
  startPage: number,
  endPage: number,
  options?: { ocrUpgradeSparse?: boolean },
): { pages: PdfPageText[]; needsBackfill: number[] } {
  const pages: PdfPageText[] = []
  const needsBackfill: number[] = []
  const ocrUpgradeSparse = options?.ocrUpgradeSparse ?? false
  for (let pageNumber = startPage; pageNumber <= endPage; pageNumber += 1) {
    const resolved = resolveOdlPreviewPageContent(pageNumber, odl, startPage, endPage)
    const markdown = resolved.text
    const text = htmlToPlainText(resolved.text)
    const needsOcr = ocrUpgradeSparse
      ? odlPageBodyNeedsOcrUpgrade(text, markdown)
      : !odlPageBodyPreviewable(text, markdown)
    if (needsOcr && !shouldSkipOdlPreviewBackfill(resolved)) {
      needsBackfill.push(pageNumber)
    }
    const row = odl.pages.find((page) => page.pageNumber === pageNumber)
    pages.push({
      pageNumber,
      text,
      markdown: markdown || text,
      ...(row?.blocks?.length ? { blocks: row.blocks } : {}),
      ...(resolved.isBlankOrNoise ? { isBlankOrNoise: true } : {}),
    })
  }
  return { pages, needsBackfill }
}

function odlPreviewCacheCoversDocument(cached: DocumentParseResult, totalPagesHint?: number): boolean {
  const total = Math.max(1, cached.totalPages || totalPagesHint || 0)
  if (total < 1) return false
  const filled = new Set(
    cached.pages
      .filter((page) => Boolean(page.text?.trim() || page.markdown?.trim()))
      .map((page) => page.pageNumber),
  )
  // Progressive probe merges only the first pages — do not treat that as a full doc.
  if (filled.size < Math.min(total, Math.max(3, Math.ceil(total * 0.5)))) return false
  for (let pageNumber = 1; pageNumber <= total; pageNumber += 1) {
    if (!filled.has(pageNumber)) return false
  }
  return true
}

export async function getOdlPreviewDocument(
  request: PdfDocumentParseRequest,
  timeoutMs: number,
  forceRefresh = false,
): Promise<DocumentParseResult> {
  const cacheKey = odlPreviewDocumentKey(request.filePath)
  if (forceRefresh) odlPreviewDocumentCache.delete(cacheKey)
  const cached = odlPreviewDocumentCache.get(cacheKey)
  if (cached && odlPreviewCacheCoversDocument(cached, request.pageRange?.end)) return cached
  if (cached && !odlPreviewCacheCoversDocument(cached, request.pageRange?.end)) {
    // Incomplete progressive merge — fall through to a real full-document parse.
    odlPreviewDocumentCache.delete(cacheKey)
  }
  const inflight = odlPreviewDocumentInflight.get(cacheKey)
  if (inflight) return inflight
  const effectiveTimeout = resolveOdlPreviewParseTimeoutMs(timeoutMs)
  const hybridEnabled = resolveOdlHybridSettings().enabled
  const promise = (
    hybridEnabled
      ? parseOdlWithOptionalHybridRetry(
          { filePath: request.filePath, profile: 'translation', password: request.password },
          effectiveTimeout,
        )
      : parseOdlFullDocument(request, timeoutMs)
  )
    .then((result) => {
      const normalized = normalizeOdlDocumentChannels(result)
      odlPreviewDocumentCache.set(cacheKey, normalized)
      odlPreviewDocumentInflight.delete(cacheKey)
      return normalized
    })
    .catch((error) => {
      odlPreviewDocumentInflight.delete(cacheKey)
      throw error
    })
  odlPreviewDocumentInflight.set(cacheKey, promise)
  return promise
}

export async function getOdlPreviewRange(
  request: PdfDocumentParseRequest,
  startPage: number,
  endPage: number,
  timeoutMs: number,
): Promise<DocumentParseResult> {
  const cacheKey = odlPreviewDocumentKey(request.filePath)
  const cached = odlPreviewDocumentCache.get(cacheKey)
  if (cached) return sliceOdlDocumentResult(cached, startPage, endPage)
  const inflight = odlPreviewDocumentInflight.get(cacheKey)
  if (inflight) return sliceOdlDocumentResult(await inflight, startPage, endPage)
  return sliceOdlDocumentResult(await getOdlPreviewDocument(request, timeoutMs), startPage, endPage)
}

/**
 * Thin scan shells after Hybrid miss still need glm-ocr. Dense Hybrid bodies
 * (≈1.2k+ chars on insurance pages) must NOT be force-replaced — that was
 * wiping bbox layout and re-introducing In-consideration duplicates
 * (e.g. TAZA SS 7 page1 3253→4127 under scanDetected force).
 */
const SCAN_SHELL_FORCE_OCR_MAX_CHARS = 1200

function progressivePagePlainLength(text: string, markdown: string): number {
  const plain = (text.trim() || markdown.trim()).replace(/\s+/g, ' ').trim()
  return plain.length
}

function progressivePageNeedsOcr(
  text: string,
  markdown: string,
  scanDetected: boolean,
  hasLayoutBlocks: boolean,
): boolean {
  if (odlPageBodyNeedsOcrUpgrade(text, markdown)) return true
  // Dense Hybrid / local body — keep text and any Phase B layout blocks.
  if (hasLayoutBlocks) return false
  if (!scanDetected) return false
  // Scan: only force OCR for thin shells, not full Hybrid pages.
  return progressivePagePlainLength(text, markdown) < SCAN_SHELL_FORCE_OCR_MAX_CHARS
}

async function parseOdlPreviewProgressiveBatch(
  request: PdfDocumentParseRequest,
  startPage: number,
  endPage: number,
  totalPages: number,
  timeoutMs: number,
): Promise<{ odl: DocumentParseResult; meta: OdlPreviewParseMeta }> {
  const pageRange = { start: startPage, end: endPage }
  let rangeResult = normalizeOdlDocumentChannels(
    await parseOdlWithOptionalHybridRetry(
      { filePath: request.filePath, profile: 'translation', password: request.password, pageRange },
      resolveOdlPreviewParseTimeoutMs(timeoutMs),
      { skipLocalWarm: Boolean(request.odlSkipLocalWarm) },
    ),
  )
  rangeResult = renormalizeOdlPageRangeResult(rangeResult, pageRange, totalPages)

  const scanDetected = odlPreviewScanDetected.has(request.filePath)
  // Hybrid pages=0 / CLI exit 2 leaves sparse local shells. Run glm-ocr in-process
  // for this batch so the UI does not depend on a later renderer OCR queue.
  const { pages, needsBackfill } = buildOdlPreviewPagesFromDocument(
    sliceOdlDocumentResult(rangeResult, startPage, endPage),
    startPage,
    endPage,
    { ocrUpgradeSparse: true },
  )
  const forcePages = pages
    .filter((page) =>
      progressivePageNeedsOcr(
        page.text,
        page.markdown ?? page.text,
        scanDetected,
        (page.blocks?.length ?? 0) > 0,
      ),
    )
    .map((page) => page.pageNumber)
  const ocrPages = [...new Set([...needsBackfill, ...forcePages])].sort((a, b) => a - b)
  if (ocrPages.length > 0) {
    logStructured(
      'knowledge-ingest',
      'info',
      `ODL preview OCR upgrade ${startPage}-${endPage}: ${ocrPages.length} page(s) (scan=${scanDetected})`,
    )
    await backfillOdlPreviewPages(
      request,
      pages,
      ocrPages,
      resolvePdfParserBackend(),
      timeoutMs,
      {
        forceOcr: true,
        onPageReady: (page) => {
          // Flush each finished OCR page into the session cache + renderer so the
          // dual-pane UI is not stuck on the probe pages while 3–12 still OCR.
          const snapshot = {
            backend: 'opendataloader' as const,
            totalPages,
            pages: [
              {
                pageNumber: page.pageNumber,
                text: page.text,
                markdown: page.markdown ?? page.text,
                ...(page.blocks?.length ? { blocks: page.blocks } : {}),
              },
            ],
            plainText: page.text,
            markdown: page.markdown ?? page.text,
          }
          mergeOdlPreviewBatchIntoCache(request.filePath, snapshot, totalPages)
          broadcastTranslationParsePage({
            path: request.filePath,
            pageNumber: page.pageNumber,
            text: page.text,
            markdown: page.markdown ?? page.text,
            totalPages,
            ...(page.blocks?.length ? { blocks: page.blocks } : {}),
          })
        },
      },
    )
    rangeResult = normalizeOdlDocumentChannels({
      ...rangeResult,
      pages: pages.map((page) => ({
        pageNumber: page.pageNumber,
        text: page.text,
        markdown: page.markdown ?? page.text,
        ...(page.blocks?.length ? { blocks: page.blocks } : {}),
      })),
      plainText: pages.map((page) => page.text).join('\n\n').trim(),
      markdown: pages.map((page) => page.markdown ?? page.text).join('\n\n').trim(),
      totalPages: Math.max(rangeResult.totalPages, totalPages),
    })
  }

  // Digital: pdf.js geometry. Scans: keep Hybrid ODL JSON bbox blocks (Phase B).
  if (!scanDetected) {
    await enrichPagesWithNativePdfLayout(request.filePath, pages)
  } else {
    await enrichPagesWithOcrLayout(request.filePath, pages)
  }
  rangeResult = normalizeOdlDocumentChannels({
    ...rangeResult,
    pages: pages.map((page) => ({
      pageNumber: page.pageNumber,
      text: page.text,
      markdown: page.markdown ?? page.text,
      ...(page.blocks?.length ? { blocks: page.blocks } : {}),
    })),
    plainText: pages.map((page) => page.text).join('\n\n').trim(),
    markdown: pages.map((page) => page.markdown ?? page.text).join('\n\n').trim(),
    totalPages: Math.max(rangeResult.totalPages, totalPages),
  })

  mergeOdlPreviewBatchIntoCache(request.filePath, rangeResult, totalPages)
  return {
    odl: sliceOdlDocumentResult(rangeResult, startPage, endPage),
    meta: { odlScanDetected: scanDetected },
  }
}

/**
 * Translation profile: OpenDataLoader markdown preview (parse button).
 *
 * Progressive (odlProgressiveBatch): Hybrid OCR per page range — merge into cache for IMA-style preview.
 * Full document (fullDocument): one ODL+Hybrid run, slice pages from cache.
 * Phase 2 (odlHybridBackfill): explicit hybrid retry when cache only has local shells.
 * Phase 3 (ocrBackfillOnly): glm-ocr only for pages ODL+Hybrid left empty.
 */
export async function parsePdfDocumentOdlPreview(
  request: PdfDocumentParseRequest,
  timeoutMs: number,
): Promise<DocumentParseResult & OdlPreviewParseMeta> {
  const startPage = request.pageRange?.start ?? 1
  const endPage = request.pageRange?.end ?? startPage
  const fallbackBackend = resolvePdfParserBackend()
  const { filePath } = request
  let meta: OdlPreviewParseMeta = {}
  const [totalPages, pdfMeta] = await Promise.all([
    resolvePdfTotalPages(filePath),
    getPdfMetadata(filePath).catch(() => null),
  ])

  let odl: DocumentParseResult
  if (request.odlHybridBackfill) {
    const attempt = await tryHybridOdlDocumentBackfill(request, timeoutMs)
    if (attempt.kind === 'unreachable') {
      meta = { hybridUnavailable: true, hybridUnavailableUrl: attempt.url }
      odl = { ...emptyOdlResult(), totalPages }
    } else if (attempt.kind === 'ok') {
      odl = request.fullDocument
        ? attempt.result
        : sliceOdlDocumentResult(attempt.result, startPage, endPage)
    } else {
      const cached = odlPreviewDocumentCache.get(odlPreviewDocumentKey(filePath))
      odl = cached
        ? request.fullDocument
          ? cached
          : sliceOdlDocumentResult(cached, startPage, endPage)
        : { ...emptyOdlResult(), totalPages }
    }
  } else if (request.ocrBackfillOnly) {
    const cached = odlPreviewDocumentCache.get(odlPreviewDocumentKey(filePath))
    odl = cached
      ? sliceOdlDocumentResult(cached, startPage, endPage)
      : { ...emptyOdlResult(), totalPages }
  } else if (request.odlWarmOnly) {
    const local = await parseOdlFullDocument(request, timeoutMs)
    odl = request.fullDocument ? local : sliceOdlDocumentResult(local, startPage, endPage)
  } else if (request.odlProgressiveBatch) {
    const progressive = await parseOdlPreviewProgressiveBatch(
      request,
      startPage,
      endPage,
      totalPages,
      timeoutMs,
    )
    odl = progressive.odl
    meta = { ...meta, ...progressive.meta }
  } else if (request.fullDocument) {
    odl = await getOdlPreviewDocument(request, timeoutMs, Boolean(request.odlPreviewReset))
  } else {
    odl = await getOdlPreviewRange(request, startPage, endPage, timeoutMs)
  }

  const { pages, needsBackfill: gateNeedsBackfill } = buildOdlPreviewPagesFromDocument(
    odl,
    startPage,
    endPage,
    {
      // ocrBackfillOnly must upgrade sparse local shells left after Hybrid pages=0 / CLI exit 2.
      ocrUpgradeSparse: Boolean(request.ocrBackfillOnly),
    },
  )
  const needsBackfill = request.ocrBackfillOnly
    ? mergeForcedOcrPages(gateNeedsBackfill, request.ocrPages, startPage, endPage)
    : gateNeedsBackfill
  if (!request.odlHybridBackfill && request.ocrBackfillOnly && needsBackfill.length > 0) {
    logStructured(
      'knowledge-ingest',
      'info',
      `ODL preview ocrBackfillOnly ${startPage}-${endPage}: ${needsBackfill.length} page(s) [${needsBackfill.join(',')}] (gate=${gateNeedsBackfill.length}, renderer=${request.ocrPages?.length ?? 0})`,
    )
    await backfillOdlPreviewPages(request, pages, needsBackfill, fallbackBackend, timeoutMs, {
      forceOcr: true,
      onPageReady: (page) => {
        mergeOdlPreviewBatchIntoCache(
          filePath,
          {
            backend: 'opendataloader',
            totalPages,
            pages: [
              {
                pageNumber: page.pageNumber,
                text: page.text,
                markdown: page.markdown ?? page.text,
                ...(page.blocks?.length ? { blocks: page.blocks } : {}),
              },
            ],
            plainText: page.text,
            markdown: page.markdown ?? page.text,
          },
          totalPages,
        )
        broadcastTranslationParsePage({
          path: filePath,
          pageNumber: page.pageNumber,
          text: page.text,
          markdown: page.markdown ?? page.text,
          totalPages,
          ...(page.blocks?.length ? { blocks: page.blocks } : {}),
        })
      },
    })
    mergeOdlPreviewBatchIntoCache(
      filePath,
      {
        backend: 'opendataloader',
        totalPages,
        pages,
        plainText: pages.map((page) => page.text).join('\n\n').trim(),
        markdown: pages.map((page) => page.markdown ?? page.text).join('\n\n').trim(),
      },
      totalPages,
    )
  } else if (!request.odlHybridBackfill && !meta.odlScanDetected) {
    // Non-OCR digital preview path: enrich with native pdf.js geometry once.
    await enrichPagesWithNativePdfLayout(filePath, pages)
  } else if (!request.odlHybridBackfill && meta.odlScanDetected) {
    // Scan path: normalize Hybrid ODL JSON bbox dims against pdf.js page size.
    await enrichPagesWithOcrLayout(filePath, pages)
  }
  return {
    backend: 'opendataloader',
    totalPages,
    plainText: pages.map((page) => page.text).join('\n\n').trim(),
    markdown: pages.map((page) => page.markdown ?? page.text).join('\n\n').trim(),
    pages,
    pageWidth: pdfMeta?.pageWidth,
    pageHeight: pdfMeta?.pageHeight,
    ...meta,
  }
}
