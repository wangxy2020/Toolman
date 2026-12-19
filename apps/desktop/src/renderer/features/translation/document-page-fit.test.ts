import { describe, expect, it } from 'vitest'
import {
  DOCUMENT_FIT_SCALE_MIN,
  resolveDocumentPageFitAvailableHeight,
  resolveDocumentPageFitCollapseMargin,
  resolveDocumentPageFitScale,
  searchDocumentPageFitScale,
  splitDocumentPageFitMarkdown,
  stripDocumentPageFitComment,
  writeDocumentPageFitMarkdown,
} from './document-page-fit'

/** Fake layout: text area in "line·px" that rewraps when the width grows by 1/scale. */
function wrappingHeight(area: number, lineHeight = 16) {
  return (scale: number) => Math.ceil((area * scale) / lineHeight) * lineHeight
}

describe('document page fit', () => {
  it('scales overflowing content down to fit (no right-pane scrollbar fallback)', () => {
    expect(resolveDocumentPageFitScale(800, 800)).toBe(1)
    expect(resolveDocumentPageFitScale(900, 800)).toBeCloseTo(800 / 900, 2)
    expect(resolveDocumentPageFitScale(4000, 800)).toBe(DOCUMENT_FIT_SCALE_MIN)
  })

  it('keeps scale 1 when the page already fits', () => {
    expect(searchDocumentPageFitScale(() => 600, 700)).toBe(1)
  })

  it('uses the wider rewrap to pick a larger scale than the plain height ratio', () => {
    const measure = wrappingHeight(1200)
    const plain = resolveDocumentPageFitScale(measure(1), 800)
    const scale = searchDocumentPageFitScale(measure, 800)
    expect(scale).toBeGreaterThan(plain)
    expect(measure(scale) * scale).toBeLessThanOrEqual(801)
  })

  it('never returns a scale whose content overflows the box', () => {
    for (const area of [900, 1300, 1700, 2500]) {
      const measure = wrappingHeight(area, 18)
      const scale = searchDocumentPageFitScale(measure, 700)
      if (scale > DOCUMENT_FIT_SCALE_MIN) expect(measure(scale) * scale).toBeLessThanOrEqual(701)
    }
  })

  it('stops at the readable floor for extremely dense pages', () => {
    expect(searchDocumentPageFitScale(() => 10_000, 500)).toBe(DOCUMENT_FIT_SCALE_MIN)
  })

  it('collapses unscaled layout height so scaled content stays top-aligned', () => {
    expect(resolveDocumentPageFitCollapseMargin(1000, 1)).toBe(0)
    expect(resolveDocumentPageFitCollapseMargin(1000, 0.62)).toBe(-380)
    expect(resolveDocumentPageFitAvailableHeight(700, 12, 12)).toBe(676)
  })

  it('writes fit settings into Markdown and reads them back', () => {
    const markdown = writeDocumentPageFitMarkdown('# Title\n\nHello', {
      fontSize: 11,
      lineHeight: 1.4,
      padding: 10,
      scale: 0.85,
      boxWidth: 520,
      boxHeight: 734,
    })
    expect(markdown).toContain('<!-- tm-doc-fit')
    expect(markdown).toContain('# Title')
    const parsed = splitDocumentPageFitMarkdown(markdown)
    expect(parsed.body).toBe('# Title\n\nHello')
    expect(parsed.fit).toEqual({
      fontSize: 11,
      lineHeight: 1.4,
      padding: 10,
      scale: 0.85,
      boxWidth: 520,
      boxHeight: 734,
    })
    expect(stripDocumentPageFitComment(markdown)).toBe('# Title\n\nHello')
  })
})
