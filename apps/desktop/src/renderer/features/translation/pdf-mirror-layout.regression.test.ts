import { describe, expect, it } from 'vitest'
import { enrichPdfLayoutIndentLevels, type PdfLayoutBlock } from '@toolman/shared'
import {
  layoutBlockStyle,
  looksLikeSignatureBlock,
  prepareGeometryLayoutBlocks,
  resolveMirrorFontWeight,
} from './pdf-layout-geometry'
import { buildTranslationDisplayBlocks } from './translation-display-blocks'
import { repairSmashedLatinWords, zipLetterRefDateRows } from './latin-word-spacing'
import { prepareParseLayoutPlain } from './document-page-parse-display'

function block(
  partial: Partial<PdfLayoutBlock> & Pick<PdfLayoutBlock, 'text' | 'x' | 'y'>,
): PdfLayoutBlock {
  return {
    width: 200,
    height: 12,
    pageWidth: 612,
    pageHeight: 792,
    fontSize: 11,
    fontWeight: 400,
    ...partial,
  }
}

describe('PDF Mirror P1/P2 regression (TBEA / NIC style)', () => {
  it('keeps letter skeleton: Ref/Date row, Re/Subject weight, nested indent', () => {
    const plain = prepareParseLayoutPlain(
      [
        "TBEA's Ref: PA/001",
        '8th Sept, 2026',
        'Re: CONTRACT No. PA/001/2018-19/HQ/W/34',
        'Subject: ClaimForVehicleDetention Charges',
        'Dear Sir,',
        '2. Calculation and Scope of the Claim',
        '1. Rigging Charges for Installation of Transformers and Accessories at Site: TZS 23,000,000.00',
        'Yours faithfully,',
      ].join('\n'),
    )
    expect(plain).toContain('Claim For Vehicle Detention')
    expect(zipLetterRefDateRows(plain).split('\n')[0]).toContain('\u001e')

    const flow = buildTranslationDisplayBlocks(plain)
    expect(flow.some((row) => row.type === 'meta-row')).toBe(true)
    expect(flow.some((row) => row.type === 'meta' && row.emphasis === 're')).toBe(true)
    expect(flow.some((row) => row.type === 'meta' && row.emphasis === 'subject')).toBe(true)
    expect(
      flow.some(
        (row) => row.type === 'heading' && row.text.includes('Calculation and Scope'),
      ),
    ).toBe(true)

    const geometry = prepareGeometryLayoutBlocks([
      block({ text: "TBEA's Ref: PA/001", x: 72, y: 720, width: 160 }),
      block({ text: '8th Sept, 2026', x: 430, y: 720, width: 100 }),
      block({
        text: 'Re: CONTRACT No. PA/001',
        x: 72,
        y: 680,
        width: 420,
        fontSize: 12,
        fontWeight: 400,
        height: 14,
      }),
      block({
        text: 'Subject: ClaimForVehicleDetention',
        x: 72,
        y: 660,
        width: 400,
        height: 12,
      }),
      block({ text: '2. Calculation and Scope of the Claim', x: 72, y: 520, width: 380, fontSize: 13, fontWeight: 700 }),
      block({
        text: '1. Rigging Charges for Installation at Site: TZS 23,000,000.00',
        x: 100,
        y: 490,
        width: 360,
      }),
      block({ text: 'Yours faithfully,', x: 390, y: 140, width: 130 }),
    ])

    expect(geometry.some((row) => row.role === 'meta-row')).toBe(true)
    expect(geometry.some((row) => row.role === 'letter-re')).toBe(true)
    expect(geometry.some((row) => row.role === 'letter-subject')).toBe(true)
    expect(geometry.some((row) => row.role === 'heading')).toBe(true)
    expect(geometry.some((row) => row.role === 'signature')).toBe(true)
    expect(
      (geometry.find((row) => row.text.startsWith('1. Rigging'))?.indentLevel ?? 0) >= 1,
    ).toBe(true)

    const reStyle = layoutBlockStyle(geometry.find((row) => row.role === 'letter-re')!)
    expect(reStyle.fontWeight).toBeGreaterThanOrEqual(700)
  })

  it('repairs smashed subject tokens and detects signature corner', () => {
    expect(repairSmashedLatinWords('EmptyTrailerMovements')).toBe('Empty Trailer Movements')
    expect(
      looksLikeSignatureBlock(
        block({ text: 'Yours faithfully,', x: 400, y: 100, width: 120 }),
      ),
    ).toBe(true)
    expect(resolveMirrorFontWeight({ fontWeight: 400, fontSize: 11 }, 'heading')).toBe(700)
    const indented = enrichPdfLayoutIndentLevels([
      block({ text: 'body', x: 72, y: 500, width: 400 }),
      block({ text: 'nest', x: 108, y: 470, width: 300 }),
    ])
    expect(indented[1]?.indentLevel).toBeGreaterThanOrEqual(1)
  })
})
