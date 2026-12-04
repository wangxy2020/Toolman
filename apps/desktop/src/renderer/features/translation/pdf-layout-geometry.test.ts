import { describe, expect, it } from 'vitest'
import {
  isCenteredBlock,
  layoutBlockInFooterBand,
  layoutBlockStyle,
  prepareGeometryLayoutBlocks,
  type PdfLayoutBlock,
} from './pdf-layout-geometry'

const base: PdfLayoutBlock = {
  text: 'TITLE',
  x: 206,
  y: 720,
  width: 200,
  height: 18,
  pageWidth: 612,
  pageHeight: 792,
}

describe('layoutBlockStyle', () => {
  it('maps PDF bottom-left points to CSS top-left percents', () => {
    const style = layoutBlockStyle(base)
    // topPt = 792 - 720 - 18 = 54 → 54/792 ≈ 6.82%
    expect(style.top).toBe(`${(54 / 792) * 100}%`)
    expect(style.left).toBe(`${(206 / 612) * 100}%`)
    expect(style.width).toBe(`${(200 / 612) * 100}%`)
    expect(style.textAlign).toBe('center')
    expect(isCenteredBlock(base)).toBe(true)
  })

  it('left-aligns body blocks away from page mid', () => {
    const body: PdfLayoutBlock = {
      ...base,
      text: 'Body',
      x: 72,
      y: 640,
      width: 200,
      height: 12,
    }
    const style = layoutBlockStyle(body)
    expect(style.textAlign).toBe('left')
    expect(isCenteredBlock(body)).toBe(false)
  })

  it('sizes type from PDF line height and keeps single lines from wrapping', () => {
    const body: PdfLayoutBlock = {
      ...base,
      text: 'Body line',
      x: 72,
      y: 640,
      width: 200,
      height: 12,
    }
    const style = layoutBlockStyle(body)
    expect(style.height).toBe(`${(12 / 792) * 100}%`)
    expect(style.fontSize).toBe(`calc(${12 / 612} * 100cqi * 0.92)`)
    expect(style.whiteSpace).toBe('pre')
    expect(style.textAlign).toBe('left')
  })
})

describe('prepareGeometryLayoutBlocks', () => {
  it('tags footer-band address lines and collapses exact duplicates', () => {
    const footer: PdfLayoutBlock = {
      text: 'P.O. Box 1234 Dar Es Salaam',
      x: 72,
      y: 40,
      width: 300,
      height: 12,
      pageWidth: 612,
      pageHeight: 792,
    }
    expect(layoutBlockInFooterBand(footer)).toBe(true)
    const prepared = prepareGeometryLayoutBlocks([
      { ...base, text: 'Body clause one' },
      footer,
      { ...footer, x: 80 },
      { ...base, text: 'Body clause one', y: 500 },
    ])
    expect(prepared.map((block) => block.text)).toEqual([
      'Body clause one',
      'P.O. Box 1234 Dar Es Salaam',
    ])
    expect(prepared[1]?.region).toBe('footer')
  })

  it('uses peeled footer markers from display text when present', () => {
    const mid: PdfLayoutBlock = {
      text: 'Tel: +255 22 123456',
      x: 72,
      y: 400,
      width: 200,
      height: 12,
      pageWidth: 612,
      pageHeight: 792,
    }
    const prepared = prepareGeometryLayoutBlocks(
      [mid],
      '<div class="tm-doc-page-footer">Tel: +255 22 123456</div>',
    )
    expect(prepared[0]?.region).toBe('footer')
  })

  it('pairs Ref/Date, tags Re/Subject roles, and separates overlapping bands', () => {
    const ref: PdfLayoutBlock = {
      text: "TBEA's Ref: ABC-2026",
      x: 72,
      y: 700,
      width: 180,
      height: 11,
      pageWidth: 612,
      pageHeight: 792,
    }
    const date: PdfLayoutBlock = {
      text: '8th Sept, 2026',
      x: 420,
      y: 700,
      width: 100,
      height: 11,
      pageWidth: 612,
      pageHeight: 792,
    }
    const reLine: PdfLayoutBlock = {
      text: 'Re: CONTRACT No. PA/001',
      x: 72,
      y: 640,
      width: 400,
      height: 14,
      pageWidth: 612,
      pageHeight: 792,
    }
    const subject: PdfLayoutBlock = {
      text: 'Subject: ClaimForVehicleDetention',
      x: 72,
      y: 628,
      width: 400,
      height: 12,
      pageWidth: 612,
      pageHeight: 792,
    }
    const prepared = prepareGeometryLayoutBlocks([ref, date, reLine, subject])
    expect(prepared.some((block) => block.role === 'meta-row' && block.metaRight)).toBe(true)
    expect(prepared.some((block) => block.role === 'letter-re')).toBe(true)
    const subjectBlock = prepared.find((block) => block.role === 'letter-subject')
    expect(subjectBlock?.text).toContain('Claim For Vehicle Detention')
    // Overlapping subject (top inside re band) is nudged down.
    const re = prepared.find((block) => block.role === 'letter-re')!
    const sub = prepared.find((block) => block.role === 'letter-subject')!
    const reBottom = 792 - re.y
    const subTop = 792 - sub.y - (sub.height ?? 0)
    expect(subTop).toBeGreaterThanOrEqual(reBottom - (re.height ?? 0) + 1)
  })

  it('applies Mirror IR weight/indent and signature role', () => {
    const body: PdfLayoutBlock = {
      text: 'We refer to the Contract.',
      x: 72,
      y: 500,
      width: 400,
      height: 11,
      fontSize: 11,
      fontWeight: 400,
      pageWidth: 612,
      pageHeight: 792,
    }
    const nested: PdfLayoutBlock = {
      text: '1. Rigging Charges for Installation at Site: TZS 23,000,000.00',
      x: 100,
      y: 470,
      width: 360,
      height: 11,
      fontSize: 11,
      fontWeight: 400,
      pageWidth: 612,
      pageHeight: 792,
    }
    const sign: PdfLayoutBlock = {
      text: 'Yours faithfully,',
      x: 380,
      y: 120,
      width: 140,
      height: 11,
      fontSize: 11,
      fontWeight: 400,
      pageWidth: 612,
      pageHeight: 792,
    }
    const prepared = prepareGeometryLayoutBlocks([body, nested, sign])
    expect((prepared.find((block) => block.text.startsWith('1.'))?.indentLevel ?? 0) >= 1).toBe(
      true,
    )
    expect(prepared.some((block) => block.role === 'signature')).toBe(true)
    const style = layoutBlockStyle({
      ...reLineFixture(),
      role: 'letter-re',
      fontWeight: 400,
      fontSize: 12,
    })
    expect(style.fontWeight).toBe(700)
  })
})

function reLineFixture(): PdfLayoutBlock {
  return {
    text: 'Re: CONTRACT',
    x: 72,
    y: 640,
    width: 400,
    height: 14,
    pageWidth: 612,
    pageHeight: 792,
  }
}
