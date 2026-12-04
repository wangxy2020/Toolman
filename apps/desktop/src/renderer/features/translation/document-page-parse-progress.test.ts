import { describe, expect, it } from 'vitest'

import {
  computeDocumentParseProgress,
  computeDocumentTranslateProgress,
  countDocumentParseAttemptCompleted,
  countDocumentTranslateAttemptCompleted,
  isDocumentPageParseAttemptComplete,
  isDocumentPageTranslateAttemptComplete,
} from './document-page-parse-progress'
import type { DocumentPageState } from './document-page-types'

function page(
  pageNumber: number,
  status: DocumentPageState['status'],
  text = 'Body text with enough letters for usable parse preview content here.',
): DocumentPageState {
  return {
    pageNumber,
    sourceText: text,
    translatedText: text,
    parsedMarkdown: text,
    status,
  }
}

describe('isDocumentPageParseAttemptComplete', () => {
  it('treats sparse parsed shells as incomplete until usable preview exists', () => {
    expect(
      isDocumentPageParseAttemptComplete(
        page(1, 'parsed', 'x'),
      ),
    ).toBe(false)
    expect(isDocumentPageParseAttemptComplete(page(1, 'empty'))).toBe(true)
    expect(isDocumentPageParseAttemptComplete(page(1, 'parsing'))).toBe(false)
  })
})

describe('countDocumentParseAttemptCompleted', () => {
  it('uses the real page denominator, not only the probe-sized pages array', () => {
    const completed = countDocumentParseAttemptCompleted(
      [page(1, 'parsed'), page(2, 'parsed')],
      48,
    )
    expect(completed).toBe(2)
  })
})

describe('computeDocumentParseProgress', () => {
  it('never shows 100% while hybrid or OCR work is still pending', () => {
    const progress = computeDocumentParseProgress({
      pages: [page(1, 'parsed'), page(2, 'parsed')],
      knownTotalPages: 2,
      parseArmed: true,
      parsingActive: true,
      odlWarmRunning: false,
      hybridBackfillRunning: true,
      ocrPending: false,
    })
    expect(progress).toEqual({ completed: 2, total: 2, percent: 99 })
  })

  it('counts idle slots in the document as incomplete while parse is armed', () => {
    const progress = computeDocumentParseProgress({
      pages: [page(1, 'parsed'), page(2, 'idle'), page(3, 'idle')],
      knownTotalPages: 5,
      parseArmed: true,
      parsingActive: true,
      odlWarmRunning: false,
      hybridBackfillRunning: false,
      ocrPending: false,
    })
    expect(progress).toEqual({ completed: 1, total: 5, percent: 20 })
  })

  it('caps at 99% when OCR queue still has work after hybrid finished', () => {
    const progress = computeDocumentParseProgress({
      pages: [page(1, 'empty'), page(2, 'empty')],
      knownTotalPages: 2,
      parseArmed: true,
      parsingActive: true,
      odlWarmRunning: false,
      hybridBackfillRunning: false,
      ocrPending: true,
    })
    expect(progress).toEqual({ completed: 2, total: 2, percent: 99 })
  })
})

describe('computeDocumentTranslateProgress', () => {
  it('counts done pages and caps below 100% while translating', () => {
    expect(isDocumentPageTranslateAttemptComplete(page(1, 'done'))).toBe(true)
    expect(isDocumentPageTranslateAttemptComplete(page(1, 'translating'))).toBe(false)
    expect(
      countDocumentTranslateAttemptCompleted(
        [page(1, 'done'), page(2, 'translating'), page(3, 'parsed')],
        3,
      ),
    ).toBe(1)

    const progress = computeDocumentTranslateProgress({
      pages: [page(1, 'done'), page(2, 'translating'), page(3, 'parsed')],
      knownTotalPages: 3,
      translationArmed: true,
      translatingActive: true,
    })
    expect(progress).toEqual({ completed: 1, total: 3, percent: 33 })
  })

  it('clears when every page finished and nothing is in flight', () => {
    expect(
      computeDocumentTranslateProgress({
        pages: [page(1, 'done'), page(2, 'empty')],
        knownTotalPages: 2,
        translationArmed: true,
        translatingActive: false,
      }),
    ).toBeNull()
  })
})