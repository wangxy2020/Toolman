import { resolvedPageCount } from './document-page-parse-helpers'
import type { DocumentPageState } from './document-page-types'
import { hasUsableParsePreviewContent } from './translation-page-source-quality'

export function isDocumentPageParseAttemptComplete(page: DocumentPageState | undefined): boolean {
  if (!page) return false
  switch (page.status) {
    case 'parsing':
    case 'idle':
    case 'loading-source':
    case 'translating':
      return false
    case 'empty':
    case 'error':
      return true
    case 'parsed':
    case 'done':
      return hasUsableParsePreviewContent(page.translatedText, page.parsedMarkdown)
    default:
      return false
  }
}

export function countDocumentParseAttemptCompleted(
  pages: DocumentPageState[],
  totalPages: number,
): number {
  const total = resolvedPageCount(totalPages, pages.length)
  if (total < 1) return 0
  const byPage = new Map(pages.map((page) => [page.pageNumber, page]))
  let completed = 0
  for (let pageNumber = 1; pageNumber <= total; pageNumber += 1) {
    if (isDocumentPageParseAttemptComplete(byPage.get(pageNumber))) completed += 1
  }
  return completed
}

export function computeDocumentParseProgress(input: {
  pages: DocumentPageState[]
  knownTotalPages: number
  parseArmed: boolean
  parsingActive: boolean
  odlWarmRunning: boolean
  hybridBackfillRunning: boolean
  ocrPending: boolean
}): { completed: number; total: number; percent: number } | null {
  if (
    !input.parseArmed &&
    !input.parsingActive &&
    !input.odlWarmRunning &&
    !input.hybridBackfillRunning
  ) {
    return null
  }

  const total = resolvedPageCount(input.knownTotalPages, input.pages.length)
  if (total < 1) return null

  const completed = countDocumentParseAttemptCompleted(input.pages, total)
  const stillRunning =
    input.odlWarmRunning ||
    input.hybridBackfillRunning ||
    input.ocrPending ||
    input.pages.some((page) => page.status === 'parsing') ||
    completed < total

  let percent = Math.min(100, Math.round((completed / total) * 100))
  if (stillRunning) percent = Math.min(99, percent)

  return { completed: Math.min(completed, total), total, percent }
}

/** A translate attempt finished for this page (Chinese, empty, or error). */
export function isDocumentPageTranslateAttemptComplete(
  page: DocumentPageState | undefined,
): boolean {
  if (!page) return false
  switch (page.status) {
    case 'done':
      return Boolean(page.translatedText.trim())
    case 'empty':
    case 'error':
      return true
    default:
      return false
  }
}

export function countDocumentTranslateAttemptCompleted(
  pages: DocumentPageState[],
  totalPages: number,
): number {
  const total = resolvedPageCount(totalPages, pages.length)
  if (total < 1) return 0
  const byPage = new Map(pages.map((page) => [page.pageNumber, page]))
  let completed = 0
  for (let pageNumber = 1; pageNumber <= total; pageNumber += 1) {
    if (isDocumentPageTranslateAttemptComplete(byPage.get(pageNumber))) completed += 1
  }
  return completed
}

export function computeDocumentTranslateProgress(input: {
  pages: DocumentPageState[]
  knownTotalPages: number
  translationArmed: boolean
  translatingActive: boolean
}): { completed: number; total: number; percent: number } | null {
  if (!input.translationArmed) return null

  const total = resolvedPageCount(input.knownTotalPages, input.pages.length)
  if (total < 1) return null

  const completed = countDocumentTranslateAttemptCompleted(input.pages, total)
  const stillRunning =
    input.translatingActive ||
    input.pages.some(
      (page) => page.status === 'translating' || page.status === 'loading-source',
    ) ||
    completed < total

  // Fully done — clear the status bar instead of sticking at 100%.
  if (!stillRunning) return null

  let percent = Math.min(100, Math.round((completed / total) * 100))
  percent = Math.min(99, percent)

  return { completed: Math.min(completed, total), total, percent }
}