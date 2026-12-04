import { describe, expect, it } from 'vitest'
import {
  extractPageTextWithLayout,
  isLikelyInvisiblePdfEmailItem,
  joinPdfLineParts,
} from './pdf-text-layout.js'
import { isCenteredBlock } from '@toolman/shared'

describe('extractPageTextWithLayout', () => {
  const pageWidth = 612
  const pageHeight = 792

  it('emits line blocks with PDF-point geometry and reading order', () => {
    const layout = extractPageTextWithLayout(
      [
        // Lower on page (smaller y) — body first in input, title second.
        { str: 'Body left', transform: [1, 0, 0, 12, 72, 640], width: 80, height: 12 },
        { str: 'TITLE', transform: [1, 0, 0, 18, 206, 720], width: 200, height: 18 },
        { str: ' more', transform: [1, 0, 0, 12, 152, 640], width: 40, height: 12 },
      ],
      pageWidth,
      pageHeight,
    )

    expect(layout.text).toBe('TITLE\nBody left more')
    expect(layout.blocks).toHaveLength(2)
    expect(layout.blocks[0]).toMatchObject({
      text: 'TITLE',
      x: 206,
      y: 720,
      width: 200,
      height: 18,
      pageWidth,
      pageHeight,
    })
    expect(layout.blocks[1]).toMatchObject({
      text: 'Body left more',
      x: 72,
      y: 640,
      pageWidth,
      pageHeight,
    })
    expect(isCenteredBlock(layout.blocks[0]!)).toBe(true)
    expect(isCenteredBlock(layout.blocks[1]!)).toBe(false)
  })

  it('inserts spaces for gapped same-baseline fragments', () => {
    const layout = extractPageTextWithLayout(
      [
        { str: '', transform: [1, 0, 0, 10, 0, 100] },
        { str: 'Hello', transform: [1, 0, 0, 10, 100, 500], width: 40 },
        { str: 'World', transform: [1, 0, 0, 10, 150, 500.4], width: 45 },
      ],
      pageWidth,
      pageHeight,
    )
    expect(layout.blocks).toHaveLength(1)
    expect(layout.blocks[0]?.text).toBe('Hello World')
    expect(layout.blocks[0]?.x).toBe(100)
    expect(layout.blocks[0]?.width).toBeCloseTo(95)
  })

  it('splits TitleCase smash even when fragments nearly touch', () => {
    expect(
      joinPdfLineParts([
        { x: 72, text: 'Claim', width: 36, height: 11, fontSize: 11, fontWeight: 400 },
        { x: 108.5, text: 'For', width: 22, height: 11, fontSize: 11, fontWeight: 400 },
        { x: 131, text: 'Vehicle', width: 48, height: 11, fontSize: 11, fontWeight: 400 },
      ]),
    ).toBe('Claim For Vehicle')
  })

  it('drops ghost Email lines that use a unique page font', () => {
    const layout = extractPageTextWithLayout(
      [
        {
          str: 'Mobile: +255 758 599 766',
          transform: [1, 0, 0, 10, 320, 750],
          width: 140,
          height: 10,
          fontName: 'g_d0_f1',
        },
        {
          str: 'Email: lanbei1002@163.com; liushangcheng@tbea.com',
          transform: [1, 0, 0, 10, 318, 735],
          width: 220,
          height: 10,
          fontName: 'g_d0_f2',
        },
        {
          str: 'Dear Sir,',
          transform: [1, 0, 0, 11, 72, 420],
          width: 70,
          height: 11,
          fontName: 'g_d0_f3',
        },
      ],
      pageWidth,
      pageHeight,
    )
    expect(layout.text).not.toContain('Email:')
    expect(layout.text).toContain('Mobile:')
    expect(layout.text).toContain('Dear Sir,')
    expect(
      isLikelyInvisiblePdfEmailItem(
        {
          str: 'Email: ghost@example.com',
          fontName: 'g_d0_f2',
        },
        new Map([
          ['g_d0_f1', 8],
          ['g_d0_f2', 1],
          ['g_d0_f3', 20],
        ]),
      ),
    ).toBe(true)
  })

  it('keeps Email lines when the same font is shared on the page', () => {
    const layout = extractPageTextWithLayout(
      [
        {
          str: 'Email: info@nictanzania.co.tz',
          transform: [1, 0, 0, 9, 72, 40],
          width: 160,
          height: 9,
          fontName: 'Helvetica',
        },
        {
          str: 'Tel: +255 22 2113823',
          transform: [1, 0, 0, 9, 72, 28],
          width: 120,
          height: 9,
          fontName: 'Helvetica',
        },
        {
          str: 'ISO Certified 9001:2015',
          transform: [1, 0, 0, 9, 72, 16],
          width: 140,
          height: 9,
          fontName: 'Helvetica',
        },
      ],
      pageWidth,
      pageHeight,
    )
    expect(layout.text).toContain('Email: info@nictanzania.co.tz')
  })

  it('captures fontSize, fontWeight, and indentLevel on line blocks', () => {
    const layout = extractPageTextWithLayout(
      [
        {
          str: 'TITLE',
          transform: [1, 0, 0, 18, 206, 720],
          width: 200,
          height: 18,
          fontName: 'Helvetica-Bold',
        },
        {
          str: 'Body',
          transform: [1, 0, 0, 11, 72, 640],
          width: 40,
          height: 11,
          fontName: 'Helvetica',
        },
        {
          str: 'Nested',
          transform: [1, 0, 0, 11, 100, 620],
          width: 50,
          height: 11,
          fontName: 'Helvetica',
        },
      ],
      pageWidth,
      pageHeight,
    )
    expect(layout.blocks[0]?.fontSize).toBe(18)
    expect(layout.blocks[0]?.fontWeight).toBe(700)
    expect(layout.blocks[1]?.fontWeight).toBe(400)
    expect((layout.blocks[2]?.indentLevel ?? 0) >= 1).toBe(true)
  })
})
