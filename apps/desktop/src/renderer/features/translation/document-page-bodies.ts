import {
  DOCUMENT_PAGE_FIT_PROSE_CAPS,
  DOCUMENT_PAGE_FIT_TABLE_CAPS,
  splitDocumentPageFitMarkdown,
  stripDocumentPageFitComment,
  type DocumentPageFitRecord,
} from './document-page-fit'
import { getCachedPageFit, setCachedPageFit } from './document-page-fit-cache'
import { seedDocumentPageNaturalFit } from './document-page-fit-shared'
import { usesDenseTablePageFit } from './translation-display-table'
import {
  hasVisibleParsePreviewBody,
  htmlPreviewToVisibleText,
  resolveParsePreviewKind,
  type ParsePreviewKind,
} from './translation-page-source-quality'
import type { DocumentPageState } from './document-page-types'
import type { TranslationDocumentPageSnapshot } from './translation-storage'

/** Display cache for one page — HTML skips the expensive strip-to-plain pass. */
export type DocumentPageBody = {
  kind: ParsePreviewKind
  plain: string
  markdown: string
  fit?: DocumentPageFitRecord
}

export function toDocumentPageBody(
  text: string,
  markdown?: string,
  options?: { documentId?: string | null; pageNumber?: number },
): DocumentPageBody | null {
  const rawMarkdown = (markdown ?? text).trim()
  const rawPlain = text.trim() || rawMarkdown
  const split = splitDocumentPageFitMarkdown(rawMarkdown)
  const bodyMarkdown = split.body || rawMarkdown
  const bodyPlain = splitDocumentPageFitMarkdown(rawPlain).body || rawPlain
  if (!hasVisibleParsePreviewBody(bodyPlain, bodyMarkdown)) return null
  const kind = resolveParsePreviewKind(bodyPlain, bodyMarkdown)
  // Session cache wins — Markdown comments lag behind maximize remesures and
  // were overwriting the live fit, so flip-back remounts jumped 字号 once.
  const cachedFit =
    options?.pageNumber != null
      ? getCachedPageFit(options.documentId, options.pageNumber)
      : null
  const fit = cachedFit ?? split.fit ?? null
  if (options?.documentId && options.pageNumber) {
    if (!cachedFit && split.fit) {
      setCachedPageFit(options.documentId, options.pageNumber, split.fit)
    }
    if (fit) {
      const table = usesDenseTablePageFit(bodyPlain, bodyMarkdown)
      seedDocumentPageNaturalFit({
        documentId: options.documentId,
        pageNumber: options.pageNumber,
        kind: table ? 'table' : 'prose',
        fontSize: fit.fontSize,
        caps: table ? DOCUMENT_PAGE_FIT_TABLE_CAPS : DOCUMENT_PAGE_FIT_PROSE_CAPS,
      })
    }
  }
  if (kind === 'html') {
    return { kind, plain: '', markdown: bodyMarkdown, ...(fit ? { fit } : {}) }
  }
  if (kind === 'markdown') {
    return { kind, plain: bodyPlain, markdown: bodyMarkdown, ...(fit ? { fit } : {}) }
  }
  return {
    kind,
    plain: htmlPreviewToVisibleText(bodyPlain),
    markdown: bodyMarkdown,
    ...(fit ? { fit } : {}),
  }
}

export function snapshotToPageBody(
  snapshot: TranslationDocumentPageSnapshot | undefined,
  documentId?: string | null,
): DocumentPageBody | null {
  if (!snapshot || snapshot.status === 'empty') return null
  const body = toDocumentPageBody(snapshot.translatedText, snapshot.parsedMarkdown, {
    documentId,
    pageNumber: snapshot.pageNumber,
  })
  // Done snapshots keep Chinese in translatedText; HTML parse markdown would
  // otherwise strip plain to '' and leave reopen blank until 翻译 is clicked.
  if (
    body &&
    snapshot.status === 'done' &&
    snapshot.translatedText.trim() &&
    !body.plain.trim()
  ) {
    return { ...body, plain: snapshot.translatedText.trim() }
  }
  return body
}

export function pageStateToPageBody(
  page: DocumentPageState,
  documentId?: string | null,
): DocumentPageBody | null {
  return toDocumentPageBody(page.translatedText, page.parsedMarkdown, {
    documentId,
    pageNumber: page.pageNumber,
  })
}

/** Snapshot index only — classify a page the first time it is displayed. */
export function createDocumentPageBodyLookup(
  snapshots: TranslationDocumentPageSnapshot[] | undefined,
  pages: DocumentPageState[],
  documentId?: string | null,
): { get: (pageNumber: number) => DocumentPageBody | undefined } {
  const snapshotByPage = new Map((snapshots ?? []).map((snapshot) => [snapshot.pageNumber, snapshot] as const))
  const pageByNumber = new Map(pages.map((page) => [page.pageNumber, page] as const))
  const cache = new Map<number, DocumentPageBody | null>()

  return {
    get(pageNumber: number) {
      if (!cache.has(pageNumber)) {
        const live = pageByNumber.get(pageNumber)
        if (live) {
          const fromLive = pageStateToPageBody(live, documentId)
          if (fromLive) {
            cache.set(pageNumber, fromLive)
          } else if (live.status === 'idle' || live.status === 'parsing') {
            // 清空 leaves idle/parsing shells before snapshots flush — do not paint
            // stale snapshot bodies (flattened claim tables) back into the right pane.
            cache.set(pageNumber, null)
          } else {
            const body = snapshotToPageBody(snapshotByPage.get(pageNumber), documentId)
            cache.set(pageNumber, body)
          }
        } else {
          const body = snapshotToPageBody(snapshotByPage.get(pageNumber), documentId)
          cache.set(pageNumber, body)
        }
      }

      const body = cache.get(pageNumber) ?? undefined
      if (!body) return undefined
      // Always surface the latest session fit (maximize remesure) even when the
      // lookup row was memoized before the window grew.
      const latestFit = getCachedPageFit(documentId, pageNumber)
      if (latestFit && latestFit !== body.fit) {
        const next = { ...body, fit: latestFit }
        cache.set(pageNumber, next)
        return next
      }
      return body
    },
  }
}

export function resolvePageForDisplay(
  page: DocumentPageState,
  body: DocumentPageBody | null | undefined,
  attachBody: boolean,
): DocumentPageState {
  // Keep live text even when the row skips rich attach — blanking off-window /
  // mid-translate rows left spinners with no preview until stop/remount.
  if (!attachBody) return page
  if (!body) return page

  const hasLiveBody = Boolean(page.translatedText.trim() || page.parsedMarkdown?.trim())
  // Live translation / done pages must keep their own text — body.plain is often
  // empty for ODL HTML and was wiping the Chinese result from the right pane.
  if (
    page.status === 'done' ||
    page.status === 'translating' ||
    page.status === 'loading-source' ||
    page.status === 'error'
  ) {
    if (page.status === 'done' && page.translatedText.trim()) {
      // Keep both Chinese and parse markdown — Card chooses by armed mode.
      // Always strip fit comments so they never paint in the right pane.
      return {
        ...page,
        translatedText: stripDocumentPageFitComment(page.translatedText),
        parsedMarkdown: page.parsedMarkdown
          ? stripDocumentPageFitComment(page.parsedMarkdown)
          : undefined,
      }
    }
    if (hasLiveBody) {
      return {
        ...page,
        translatedText: stripDocumentPageFitComment(page.translatedText),
        parsedMarkdown: page.parsedMarkdown
          ? stripDocumentPageFitComment(page.parsedMarkdown)
          : undefined,
      }
    }
    // Restored lightweight / translating shells: attach snapshot body so reopen
    // is not blank. Prefer markdown when plain was stripped for HTML tables.
    return {
      ...page,
      translatedText: stripDocumentPageFitComment(body.plain || body.markdown),
      parsedMarkdown: body.markdown || undefined,
    }
  }
  return {
    ...page,
    translatedText: stripDocumentPageFitComment(body.plain || page.translatedText),
    parsedMarkdown: body.markdown,
  }
}
