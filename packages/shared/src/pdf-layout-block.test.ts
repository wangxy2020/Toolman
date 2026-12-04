import { describe, expect, it } from 'vitest'
import {
  enrichPdfLayoutIndentLevels,
  inferFontWeightFromName,
  isCenteredBlock,
  isRightAlignedBlock,
  medianPdfLayoutLineGap,
  resolvePdfLayoutAlign,
  type PdfLayoutBlock,
} from './pdf-layout-block.js'

function block(
  partial: Partial<PdfLayoutBlock> & Pick<PdfLayoutBlock, 'x' | 'text'>,
): PdfLayoutBlock {
  return {
    y: 700,
    pageWidth: 612,
    pageHeight: 792,
    width: 200,
    height: 12,
    ...partial,
  }
}

describe('isCenteredBlock', () => {
  it('detects blocks whose center is near page mid', () => {
    expect(isCenteredBlock(block({ text: 'TITLE', x: 206, width: 200 }))).toBe(true)
  })

  it('rejects left-aligned body text', () => {
    expect(isCenteredBlock(block({ text: 'Body', x: 72, width: 200 }))).toBe(false)
  })

  it('treats missing width as a point at x', () => {
    expect(isCenteredBlock(block({ text: 'mid', x: 306, width: undefined }))).toBe(true)
    expect(isCenteredBlock(block({ text: 'left', x: 72, width: undefined }))).toBe(false)
  })

  it('respects custom tolerance', () => {
    const near = block({ text: 'near', x: 186, width: 200 })
    expect(isCenteredBlock(near, 0.02)).toBe(false)
    expect(isCenteredBlock(near, 0.08)).toBe(true)
  })

  it('does not center wide body columns that span the page mid', () => {
    expect(isCenteredBlock(block({ text: 'Long body', x: 72, width: 468 }))).toBe(false)
  })
})

describe('Mirror IR helpers', () => {
  it('infers font weight from PDF font names', () => {
    expect(inferFontWeightFromName('Helvetica-Bold')).toBe(700)
    expect(inferFontWeightFromName('TimesNewRomanPSMT')).toBe(400)
    expect(inferFontWeightFromName('Arial-Black')).toBe(800)
  })

  it('detects right-aligned signature-style boxes', () => {
    expect(isRightAlignedBlock(block({ text: 'Date', x: 420, width: 120 }))).toBe(true)
    expect(isRightAlignedBlock(block({ text: 'Body', x: 72, width: 400 }))).toBe(false)
  })

  it('assigns indent levels from body-left quartile', () => {
    const enriched = enrichPdfLayoutIndentLevels([
      block({ text: 'Body one', x: 72, width: 400, y: 700 }),
      block({ text: 'Body two', x: 74, width: 400, y: 680 }),
      block({ text: '1. Nested', x: 96, width: 360, y: 660 }),
      block({ text: 'deeper', x: 120, width: 300, y: 640 }),
    ])
    expect(enriched[0]?.indentLevel).toBe(0)
    expect(enriched[2]?.indentLevel).toBeGreaterThanOrEqual(1)
    expect(resolvePdfLayoutAlign(enriched[0]!)).toBe('left')
  })

  it('computes median line gap for rhythm', () => {
    const gap = medianPdfLayoutLineGap([
      block({ text: 'a', x: 72, y: 700, height: 12 }),
      block({ text: 'b', x: 72, y: 680, height: 12 }),
      block({ text: 'c', x: 72, y: 660, height: 12 }),
    ])
    // top a=792-700-12=80; bottom a=92; top b=100 → gap 8
    expect(gap).toBe(8)
  })
})
