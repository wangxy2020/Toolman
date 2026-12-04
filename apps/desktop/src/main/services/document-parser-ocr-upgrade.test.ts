import { describe, expect, it } from 'vitest'
import {
  mergeForcedOcrPages,
  odlPageBodyNeedsOcrUpgrade,
  odlPageBodyPreviewable,
} from './document-parser-translation'

describe('odlPageBodyNeedsOcrUpgrade', () => {
  it('flags empty and marker-only bodies', () => {
    expect(odlPageBodyNeedsOcrUpgrade('', '')).toBe(true)
    expect(odlPageBodyNeedsOcrUpgrade('【第 1 页/12】', '【第 1 页/12】')).toBe(true)
  })

  it('flags sparse local shells that previewable still accepts', () => {
    const sparse = 'Dear Sir'
    expect(odlPageBodyPreviewable(sparse, sparse)).toBe(true)
    expect(odlPageBodyNeedsOcrUpgrade(sparse, sparse)).toBe(true)
  })

  it('accepts dense page text as complete enough to skip OCR', () => {
    const dense = Array.from(
      { length: 8 },
      () =>
        'The Insurers will indemnify the Insured in respect of reasonable charges payable by the Insured.',
    ).join(' ')
    expect(odlPageBodyNeedsOcrUpgrade(dense, dense)).toBe(false)
  })

  it('does not treat sparse HTML shells as complete', () => {
    const html = '<table><tr><td>Item</td><td>1</td></tr></table>'
    expect(odlPageBodyNeedsOcrUpgrade('', html)).toBe(true)
  })
})

describe('mergeForcedOcrPages', () => {
  it('keeps gate result when the renderer sent no pages', () => {
    expect(mergeForcedOcrPages([3], undefined, 1, 12)).toEqual([3])
    expect(mergeForcedOcrPages([3], [], 1, 12)).toEqual([3])
  })

  it('adds renderer pages the main usable gate would have skipped', () => {
    // 24–159 letter shells pass odlPageBodyNeedsOcrUpgrade but are demoted by the renderer.
    const shell = 'Policy schedule header and footer text only for this page'
    expect(odlPageBodyNeedsOcrUpgrade(shell, shell)).toBe(false)
    expect(mergeForcedOcrPages([], [5, 4], 1, 12)).toEqual([4, 5])
  })

  it('dedupes and drops pages outside the parsed range', () => {
    expect(mergeForcedOcrPages([2, 3], [3, 4, 20], 1, 12)).toEqual([2, 3, 4])
  })
})
