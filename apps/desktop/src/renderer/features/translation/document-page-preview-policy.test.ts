import { describe, expect, it } from 'vitest'
import {
  PDF_PREVIEW_ACTIVE_RADIUS,
  PDF_PREVIEW_FAST_MAX_WIDTH,
  PDF_PREVIEW_MAX_RENDER_WIDTH,
  PDF_PREVIEW_PREFETCH_AHEAD,
  PDF_PREVIEW_PREFETCH_BEHIND,
  resolvePdfPreviewActive,
  resolvePdfPreviewDirection,
  resolvePdfPreviewFetchPages,
  resolvePdfPreviewPriority,
  resolvePdfPreviewFastWidth,
  resolvePdfPreviewSharpWidth,
  resolveParseBodyAttachFlags,
} from './document-page-preview-policy'

describe('document-page-preview-policy', () => {
  it('activates current ±1 so page 2 can paint from cache while page 1 is focused', () => {
    expect(PDF_PREVIEW_ACTIVE_RADIUS).toBe(1)
    expect(
      resolvePdfPreviewActive({
        pageNumber: 1,
        currentPage: 1,
        readyPage: null,
        totalPages: 20,
        direction: 1,
      }),
    ).toBe(true)
    expect(
      resolvePdfPreviewActive({
        pageNumber: 2,
        currentPage: 1,
        readyPage: null,
        totalPages: 20,
        direction: 1,
      }),
    ).toBe(true)
    expect(
      resolvePdfPreviewActive({
        pageNumber: 3,
        currentPage: 1,
        readyPage: null,
        totalPages: 20,
        direction: 1,
      }),
    ).toBe(false)
  })

  it('prefetches one ahead and one behind so flips stay warm without flooding the queue', () => {
    expect(PDF_PREVIEW_PREFETCH_AHEAD).toBe(1)
    expect(PDF_PREVIEW_PREFETCH_BEHIND).toBe(1)
    expect(
      resolvePdfPreviewFetchPages({
        currentPage: 4,
        totalPages: 20,
        readyPage: null,
        direction: 1,
      }),
    ).toEqual([
      { pageNumber: 4, priority: 'visible' },
      { pageNumber: 5, priority: 'prefetch' },
      { pageNumber: 3, priority: 'prefetch' },
    ])
  })

  it('keeps the same lookahead shape on first open and while paging', () => {
    expect(
      resolvePdfPreviewFetchPages({
        currentPage: 1,
        totalPages: 48,
        readyPage: null,
        direction: 1,
      }).map((item) => item.pageNumber),
    ).toEqual([1, 2])
    expect(
      resolvePdfPreviewFetchPages({
        currentPage: 10,
        totalPages: 30,
        readyPage: 10,
        direction: 1,
        extent: 'far',
      }).map((item) => item.pageNumber),
    ).toEqual([10, 11, 9])
    expect(
      resolvePdfPreviewFetchPages({
        currentPage: 10,
        totalPages: 30,
        readyPage: 10,
        direction: -1,
        extent: 'near',
      }).map((item) => item.pageNumber),
    ).toEqual([10, 9, 11])
  })

  it('activates the previous neighbor when scrolling up', () => {
    expect(resolvePdfPreviewDirection(8, 7)).toBe(-1)
    expect(
      resolvePdfPreviewActive({
        pageNumber: 6,
        currentPage: 7,
        readyPage: 7,
        totalPages: 20,
        direction: -1,
      }),
    ).toBe(true)
  })

  it('marks the current page as the visible render', () => {
    expect(resolvePdfPreviewPriority(4, 4)).toBe('visible')
    expect(resolvePdfPreviewPriority(5, 4)).toBe('prefetch')
  })

  it('uses readable ≤960 then sharp ≤2880', () => {
    expect(PDF_PREVIEW_FAST_MAX_WIDTH).toBe(960)
    expect(PDF_PREVIEW_MAX_RENDER_WIDTH).toBe(2880)
    expect(resolvePdfPreviewFastWidth(800)).toBe(800)
    expect(resolvePdfPreviewFastWidth(1200)).toBe(960)
    expect(resolvePdfPreviewFastWidth(400)).toBe(400)
    expect(resolvePdfPreviewSharpWidth(400)).toBeGreaterThan(resolvePdfPreviewFastWidth(400))
    expect(resolvePdfPreviewSharpWidth(800)).toBeGreaterThan(resolvePdfPreviewFastWidth(800))
    expect(resolvePdfPreviewSharpWidth(800)).toBeLessThanOrEqual(PDF_PREVIEW_MAX_RENDER_WIDTH)
    expect(resolvePdfPreviewSharpWidth(3000)).toBe(PDF_PREVIEW_MAX_RENDER_WIDTH)
  })

  it('attaches plain text for mounted rows and rich content only on the focused page', () => {
    expect(
      resolveParseBodyAttachFlags({
        isPdf: true,
        pageNumber: 2,
        currentPage: 2,
        startPage: 1,
        endPage: 5,
      }),
    ).toEqual({ attachPlain: true, attachRich: true })
    expect(
      resolveParseBodyAttachFlags({
        isPdf: true,
        pageNumber: 1,
        currentPage: 2,
        startPage: 1,
        endPage: 5,
      }),
    ).toEqual({ attachPlain: true, attachRich: false })
    expect(
      resolveParseBodyAttachFlags({
        isPdf: true,
        pageNumber: 5,
        currentPage: 2,
        startPage: 1,
        endPage: 5,
      }),
    ).toEqual({ attachPlain: true, attachRich: false })
    expect(
      resolveParseBodyAttachFlags({
        isPdf: true,
        pageNumber: 6,
        currentPage: 2,
        startPage: 1,
        endPage: 5,
      }),
    ).toEqual({ attachPlain: false, attachRich: false })
    expect(
      resolveParseBodyAttachFlags({
        isPdf: false,
        pageNumber: 3,
        currentPage: 1,
      }),
    ).toEqual({ attachPlain: true, attachRich: true })
  })
})
