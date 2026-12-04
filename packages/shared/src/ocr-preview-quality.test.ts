import { describe, expect, it } from 'vitest'
import {
  collapseConsecutiveDuplicateBlocks,
  computeOcrPageRegionConsensus,
  detectOcrCollapsedContent,
  isUsableOdlPreviewContent,
  mergeOcrPageBandTexts,
  relocateMisplacedOcrHeader,
  resolveOcrPageBandRanges,
  segmentOcrPageRegions,
  stripOcrCollapsedContent,
  wrapOcrPageRegionsHtml,
} from './ocr-preview-quality.js'

const NIC_HEADER = [
  'TANZANIA',
  'THE UNITED REPUBLIC OF TANZANIA',
  'MINISTRY OF FINANCE',
  'NATIONAL INSURANCE CORPORATION (NIC)',
  'SISI NDIYO BIMA',
].join('\n')

const NIC_FOOTER = [
  'NIC Insurance House',
  'Samora Avenue / Pamba Road',
  'P.O. Box 9264',
  'Dar es Salaam, Tanzania',
  'Tel: +255 22 2113823',
  'Email: info@nictanzania.co.tz',
  'ISO Certified 9001:2015',
].join('\n')

const NIC_BODY = [
  'CAR PROTECTOR POLICY',
  '',
  'Whereas the Insured has applied to the Corporation for the insurance.',
  'Subject otherwise to the terms and conditions of this Policy.',
].join('\n')

describe('ocr-preview-quality', () => {
  it('detects blank-line separated duplicate runs', () => {
    const text = Array.from({ length: 40 }, () => '27').join('\n\n')
    expect(detectOcrCollapsedContent(text).isCollapsed).toBe(true)
    expect(stripOcrCollapsedContent(text)).toBe('')
  })

  it('detects short-token spam even when a longer trailer is the last line', () => {
    const text = [...Array.from({ length: 40 }, () => '27'), 'Negotiation minutes trailer line'].join(
      '\n',
    )
    expect(detectOcrCollapsedContent(text).isCollapsed).toBe(true)
    // Trailer may survive strip; detection itself must still flag the spam run.
    expect(detectOcrCollapsedContent(text).maxConsecutiveDuplicateRun).toBeGreaterThanOrEqual(15)
  })

  it('salvages meaningful lines mixed with collapsed numeric noise', () => {
    const text = [
      'Click Download to see negotiation minutes.',
      'SAR',
      ...Array.from({ length: 40 }, () => '27'),
    ].join('\n\n')
    expect(stripOcrCollapsedContent(text)).toBe(
      'Click Download to see negotiation minutes.\nSAR',
    )
  })

  it('marks collapsed preview as unusable', () => {
    const spam = Array.from({ length: 40 }, () => '27').join('\n')
    expect(isUsableOdlPreviewContent(spam)).toBe(false)
  })

  it('accepts healthy preview content', () => {
    expect(isUsableOdlPreviewContent('# CONTRACT FOR Hamlet Electrification Project')).toBe(true)
  })

  it('rejects sparse Hybrid/local shells that only clear a few letters', () => {
    expect(isUsableOdlPreviewContent('Dear Sir')).toBe(false)
    expect(isUsableOdlPreviewContent('Page header only')).toBe(false)
    expect(isUsableOdlPreviewContent('索赔通知')).toBe(false)
  })

  it('accepts long English insurance prose despite low uniqueCharRatio', () => {
    // Mirrors EAR policy scan OCR (pp.21–22): dense English clauses where
    // uniqueChars/totalChars falls below minUniqueCharRatio (~0.05) as length grows.
    const clause =
      'Claim Preparation Cost — The Insurers will indemnify the Insured in respect of ' +
      'reasonable charges payable by the Insured to their professional accountants for ' +
      'producing particulars required by the Insurers in connection with a claim. '
    const text = Array.from({ length: 25 }, (_, index) => `${clause} Endorsement ${index + 22}.`).join(
      '\n',
    )
    const detection = detectOcrCollapsedContent(text)
    expect(detection.uniqueCharRatio).toBeLessThan(0.05)
    expect(detection.isCollapsed).toBe(false)
    expect(isUsableOdlPreviewContent(text)).toBe(true)
  })

  it('still flags low-alphabet spam via uniqueCharRatio branch', () => {
    const spam = Array.from({ length: 20 }, () => '..').join('\n')
    expect(detectOcrCollapsedContent(spam).isCollapsed).toBe(true)
    expect(isUsableOdlPreviewContent(spam)).toBe(false)
  })

  it('moves a trailing NIC letterhead block to the top of the page', () => {
    const relocated = relocateMisplacedOcrHeader(`${NIC_BODY}\n\n${NIC_HEADER}`)
    expect(relocated.startsWith('TANZANIA')).toBe(true)
    expect(relocated).toContain('CAR PROTECTOR POLICY')
    expect(relocated.indexOf('TANZANIA')).toBeLessThan(relocated.indexOf('CAR PROTECTOR'))
    // Already-correct order stays put.
    expect(relocateMisplacedOcrHeader(`${NIC_HEADER}\n\n${NIC_BODY}`).startsWith('TANZANIA')).toBe(
      true,
    )
  })

  it('relocates letterhead when OCR used only single newlines', () => {
    const raw = [NIC_BODY.replace(/\n\n/g, '\n'), NIC_HEADER, NIC_FOOTER].join('\n')
    const relocated = relocateMisplacedOcrHeader(raw)
    expect(relocated.startsWith('TANZANIA')).toBe(true)
    expect(relocated.indexOf('TANZANIA')).toBeLessThan(relocated.indexOf('CAR PROTECTOR'))
    expect(relocated.indexOf('CAR PROTECTOR')).toBeLessThan(relocated.indexOf('NIC Insurance House'))
    expect(relocated).toContain('SISI NDIYO BIMA')
  })

  it('splits glued trailing letterhead+footer and keeps footer last', () => {
    const raw = `${NIC_BODY}\n\n${NIC_HEADER}\n${NIC_FOOTER}`
    const regions = segmentOcrPageRegions(raw)
    expect(regions.header).toContain('SISI NDIYO BIMA')
    expect(regions.header).not.toContain('NIC Insurance House')
    expect(regions.footer).toContain('NIC Insurance House')
    expect(regions.footer).toContain('ISO Certified')
    expect(regions.body).toContain('CAR PROTECTOR POLICY')
    const relocated = relocateMisplacedOcrHeader(raw)
    expect(relocated.indexOf('TANZANIA')).toBeLessThan(relocated.indexOf('CAR PROTECTOR'))
    expect(relocated.indexOf('CAR PROTECTOR')).toBeLessThan(relocated.indexOf('NIC Insurance House'))
  })

  it('keeps the full letterhead together when blank lines split the crest', () => {
    // Reflow historically inserted a blank before SISI (roman false-positive).
    const splitHeader = [
      'TANZANIA',
      'THE UNITED REPUBLIC OF TANZANIA',
      'MINISTRY OF FINANCE',
      'NATIONAL INSURANCE CORPORATION (NIC)',
      '',
      'SISI NDIYO BIMA',
    ].join('\n')
    const raw = `${NIC_BODY}\n\n${splitHeader}\n\n${NIC_FOOTER}`
    const relocated = relocateMisplacedOcrHeader(raw)
    expect(relocated.indexOf('SISI NDIYO BIMA')).toBeLessThan(relocated.indexOf('CAR PROTECTOR'))
    expect(relocated.indexOf('CAR PROTECTOR')).toBeLessThan(relocated.indexOf('NIC Insurance House'))
  })

  it('wraps header and footer in muted region markup', () => {
    const html = wrapOcrPageRegionsHtml(`${NIC_HEADER}\n\n${NIC_BODY}\n\n${NIC_FOOTER}`)
    expect(html).toContain('class="tm-doc-page-header"')
    expect(html).toContain('class="tm-doc-page-footer"')
    expect(html).toContain('SISI NDIYO BIMA')
    expect(html).toContain('CAR PROTECTOR POLICY')
    expect(html.indexOf('tm-doc-page-header')).toBeLessThan(html.indexOf('CAR PROTECTOR'))
    expect(html.indexOf('CAR PROTECTOR')).toBeLessThan(html.indexOf('tm-doc-page-footer'))
  })

  it('keeps single-page ALL-CAPS section titles in the body', () => {
    const page = [
      'LOSS OR DAMAGE TO MOTOR CAR SECTION',
      'EXCEPTIONS TO SECTION I',
      '',
      'The Corporation will indemnify the Insured against loss or damage.',
    ].join('\n')
    const regions = segmentOcrPageRegions(page)
    expect(regions.header).toBe('')
    expect(regions.body).toContain('LOSS OR DAMAGE TO MOTOR CAR SECTION')
    expect(regions.body).toContain('EXCEPTIONS TO SECTION I')
  })

  it('does not peel letter salutations / subjects as gray page-header', () => {
    const page = [
      'Claims Department',
      'Legal Department',
      'Subject: Motor Claim Notification',
      'Dear Sir,',
      'We refer to the above matter.',
    ].join('\n')
    const regions = segmentOcrPageRegions(page)
    expect(regions.header).toBe('')
    expect(regions.body).toContain('Dear Sir,')
    expect(regions.body).toContain('Subject: Motor Claim Notification')
    const html = wrapOcrPageRegionsHtml(relocateMisplacedOcrHeader(page))
    expect(html).not.toContain('tm-doc-page-header')
  })

  it('keeps TANESCO recipient address in body instead of gray page-footer', () => {
    const page = [
      "TBEA's Ref: TBEA/TTGRUP/LOT1/2026075",
      'Date: 8th Sept, 2026',
      'Tanzania Electric Supply Company Ltd,',
      'P.O Box 453,',
      'Dodoma, Tanzania',
      'Attention: Managing Director',
      'Dear Sir,',
      'We refer to the Contract.',
      'Yours faithfully,',
    ].join('\n')
    const regions = segmentOcrPageRegions(page)
    expect(regions.footer).toBe('')
    expect(regions.body).toContain('Tanzania Electric Supply Company Ltd,')
    expect(regions.body).toContain('P.O Box 453,')
    expect(regions.body).toContain('Dodoma, Tanzania')
    const html = wrapOcrPageRegionsHtml(page)
    expect(html).not.toContain('tm-doc-page-footer')
  })

  it('does not peel claim rows that mention Dar es Salaam as page-footer', () => {
    const page = [
      '2. Calculation and Scope of the Claim',
      'Escort Vehicle - Dar es Salaam',
      '3,900,000.00 Claimed in full. 3,900,000.00',
      'to Bukoba',
      'Total Claim Excluding VAT 122,259,090.91',
    ].join('\n')
    const regions = segmentOcrPageRegions(page)
    expect(regions.footer).toBe('')
    expect(regions.body).toContain('Escort Vehicle - Dar es Salaam')
  })

  it('does not glue a section title onto the NIC crest as header', () => {
    const page = [
      NIC_HEADER,
      'LOSS OR DAMAGE TO MOTOR CAR SECTION',
      'The Corporation will indemnify the Insured.',
      '',
      NIC_FOOTER,
    ].join('\n')
    const regions = segmentOcrPageRegions(page)
    expect(regions.header).toContain('SISI NDIYO BIMA')
    expect(regions.header).not.toContain('LOSS OR DAMAGE')
    expect(regions.body).toContain('LOSS OR DAMAGE TO MOTOR CAR SECTION')
    expect(regions.body).not.toContain('SISI NDIYO BIMA')
    expect(regions.footer).toContain('NIC Insurance House')
  })

  it('grays shared crest via multi-page consensus but not unique section titles', () => {
    const page1 = [
      NIC_HEADER,
      '',
      'LOSS OR DAMAGE TO MOTOR CAR SECTION',
      'The Corporation will indemnify against loss to the motor car.',
      '',
      NIC_FOOTER,
    ].join('\n')
    const page2 = [
      NIC_HEADER,
      '',
      'LIABILITY TO THIRD PARTIES SECTION',
      'The Corporation will indemnify the Insured against liability.',
      '',
      NIC_FOOTER,
    ].join('\n')
    const consensus = computeOcrPageRegionConsensus([page1, page2])
    expect(consensus?.header).toContain('SISI NDIYO BIMA')
    expect(consensus?.header).not.toContain('LOSS OR DAMAGE')
    expect(consensus?.header).not.toContain('LIABILITY TO THIRD')
    expect(consensus?.footer).toContain('NIC Insurance House')

    const regions = segmentOcrPageRegions(page1, consensus)
    expect(regions.header).toContain('SISI NDIYO BIMA')
    expect(regions.body).toContain('LOSS OR DAMAGE TO MOTOR CAR SECTION')
    expect(regions.body).not.toContain('SISI NDIYO BIMA')
    expect(regions.body).not.toContain('NIC Insurance House')
    expect(regions.footer).toContain('ISO Certified')
  })

  it('strips header/footer duplicates from body after wrap', () => {
    const raw = `${NIC_HEADER}\n\n${NIC_BODY}\n\n${NIC_HEADER}\n\n${NIC_FOOTER}`
    const regions = segmentOcrPageRegions(raw)
    expect(regions.header).toContain('SISI NDIYO BIMA')
    expect(regions.body).toContain('CAR PROTECTOR POLICY')
    expect(regions.body).not.toContain('SISI NDIYO BIMA')
    const html = wrapOcrPageRegionsHtml(raw)
    expect(html.match(/SISI NDIYO BIMA/g)?.length).toBe(1)
  })

  it('collapses consecutive duplicate OCR paragraphs', () => {
    const paragraph =
      'Whereas the Insured has applied to the Corporation for the insurance cover under this Policy and has paid the premium.'
    const collapsed = collapseConsecutiveDuplicateBlocks(`${paragraph}\n\n${paragraph}\n\nNext clause.`)
    expect(collapsed.match(/Whereas the Insured/g)?.length).toBe(1)
    expect(collapsed).toContain('Next clause.')
  })

  it('collapses non-consecutive near-duplicate large blocks (keep first)', () => {
    const paragraph =
      'Whereas the Insured has applied to the Corporation for the insurance cover under this Policy and has paid the premium in full as required.'
    const collapsed = relocateMisplacedOcrHeader(
      `${paragraph}\n\nLOSS OR DAMAGE TO MOTOR CAR SECTION\n\nThe Corporation will indemnify the Insured.\n\n${paragraph}`,
    )
    expect(collapsed.match(/Whereas the Insured has applied/g)?.length).toBe(1)
    expect(collapsed).toContain('LOSS OR DAMAGE TO MOTOR CAR SECTION')
  })

  it('does not invent consensus header/footer lines missing from the page', () => {
    const page1 = `${NIC_HEADER}\n\nBody one.\n\n${NIC_FOOTER}`
    const page2 = `${NIC_HEADER}\n\nBody two.\n\n${NIC_FOOTER}`
    const consensus = computeOcrPageRegionConsensus([page1, page2])
    expect(consensus?.header).toContain('SISI NDIYO BIMA')

    // Page without crest/footer — consensus must not inject foreign letterhead.
    const bare = [
      'LOSS OR DAMAGE TO MOTOR CAR SECTION',
      'The Corporation will indemnify the Insured against loss or damage to the Motor Car.',
    ].join('\n\n')
    const regions = segmentOcrPageRegions(bare, consensus)
    expect(regions.header).toBe('')
    expect(regions.footer).toBe('')
    expect(regions.body).not.toContain('TANZANIA')
    expect(regions.body).not.toContain('NIC Insurance House')
    expect(regions.body).toContain('LOSS OR DAMAGE TO MOTOR CAR SECTION')
  })

  it('does not treat Policy No / Insured Name / product title as gray header', () => {
    const page = [
      'CAR PROTECTOR INSURANCE POLICY',
      'POLICY NO: IMIS/G/249667/258485/2026',
      'INSURED NAME: TBEA CO. LIMITED',
      '',
      'In consideration of the insured having paid the premium.',
    ].join('\n')
    const regions = segmentOcrPageRegions(page)
    expect(regions.header).toBe('')
    expect(regions.body).toContain('POLICY NO')
    expect(regions.body).toContain('INSURED NAME')
    expect(regions.body).toContain('CAR PROTECTOR INSURANCE POLICY')
  })

  it('restores crest→body order for screenshot-style glm-ocr disorder + duplication', () => {
    // Mirrors TAZA SS 7 page-1: Policy No rose to top, crest sank, title+opening duplicated.
    const titleMeta = [
      'CAR PROTECTOR INSURANCE POLICY',
      'POLICY NO: IMIS/G/249667/258485/2026',
      'INSURED NAME: TBEA CO. LIMITED!',
    ].join('\n')
    const opening =
      'In consideration of the insured having paid to the Corporation the premium for this Policy.'
    const bodyMid = [
      'LOSS OR DAMAGE TO MOTOR CAR SECTION',
      'The Corporation will indemnify the Insured against loss or damage to the Motor Car.',
    ].join('\n')
    // Single newlines between title/meta/opening (as glm-ocr often emits).
    const raw = [
      `${titleMeta}\n${opening}`,
      bodyMid,
      NIC_HEADER,
      `${titleMeta}\n${opening}`,
      NIC_FOOTER,
    ].join('\n\n')

    const relocated = relocateMisplacedOcrHeader(raw)
    expect(relocated.indexOf('TANZANIA')).toBeLessThan(relocated.indexOf('CAR PROTECTOR'))
    expect(relocated.indexOf('CAR PROTECTOR')).toBeLessThan(relocated.indexOf('POLICY NO'))
    expect(relocated.indexOf('POLICY NO')).toBeLessThan(relocated.indexOf('LOSS OR DAMAGE'))
    expect(relocated.indexOf('LOSS OR DAMAGE')).toBeLessThan(relocated.indexOf('NIC Insurance House'))
    expect(relocated.match(/CAR PROTECTOR INSURANCE POLICY/g)?.length).toBe(1)
    expect(relocated.match(/In consideration of the insured/g)?.length).toBe(1)

    const regions = segmentOcrPageRegions(raw)
    expect(regions.header).toContain('SISI NDIYO BIMA')
    expect(regions.header).not.toContain('POLICY NO')
    expect(regions.header).not.toContain('CAR PROTECTOR')
    expect(regions.body).toContain('POLICY NO')
    expect(regions.body).not.toContain('SISI NDIYO BIMA')
    expect(regions.footer).toContain('NIC Insurance House')
  })

  it('peels blank-separated NIC crest and Bima House footer (TAZA SS 7 page-1)', () => {
    const raw = [
      'THE UNITED REPUBLIC OF TANZANIA',
      '',
      'MINISTRY OF FINANCE',
      '',
      'NATIONAL INSURANCE CORPORATION (NIC)',
      '',
      'CAR PROTECTOR INSURANCE POLICY',
      'POLICY NO : 100/800/1/000757/2025',
      'INSURED NAME: TANZANIA ZOOLOGICAL ASSOCIATION (TAZA)',
      '',
      'In consideration of the insured having paid and the National Insurance Corporation of (T) Ltd (hereinafter called the Corporation) having received the premium (and/or additional premium) the Corporation will pay an amount not exceeding the amount stipulated in the policy schedule per event for protection and removal of the car to the nearest repairer and the insured may give instruction for repairs to be executed without previous consent of the Corporation to an extent of but not exceeding the amount in the policy schedule, provided that a detailed estimate is first obtained and immediately forwarded and approved to the Corporation.',
      '',
      'WHEREAS the insured by a proposal and declaration which shall be the basis of this contract and is deemed to be incorporated herein has applied to the Corporation for the insurance hereinafter contained and has paid or agreed to pay the premium as consideration for such insurance.',
      '',
      '(i) The due observance and fulfilment of the terms of this Policy.',
      '',
      'In consideration of the insured having paid and the National Insurance Corporation of (T) Ltd (hereinafter called the Corporation) having received the premium (and/or additional premium) the Corporation will pay an amount not exceeding the amount stipulated in the policy schedule per event for protection and removal of the car to the nearest repairer and the insured may give instruction for repairs to be executed without previous consent of the Corporation to an extent of but not exceeding the amount in the policy schedule, provided that a detailed estimate is first obtained and immediately forwarded and approved to the Corporation.',
      '',
      'Bima House, Samora Avenue / Pamba Road Junction',
      'P.O. Box 9262',
      'DAR ES SALAAM, TANZANIA',
      'Tel: +255 22 2113823',
      'Email: info@nictanzania.co.tz',
      'GP - TANZANIA',
    ].join('\n')

    const regions = segmentOcrPageRegions(raw)
    expect(regions.header).toContain('THE UNITED REPUBLIC OF TANZANIA')
    expect(regions.header).toContain('NATIONAL INSURANCE CORPORATION (NIC)')
    expect(regions.header).not.toContain('CAR PROTECTOR')
    expect(regions.footer).toContain('Bima House')
    expect(regions.footer).toContain('P.O. Box 9262')
    expect(regions.body).not.toContain('Bima House')
    expect(regions.body.match(/In consideration of the insured/g)?.length).toBe(1)

    const html = wrapOcrPageRegionsHtml(relocateMisplacedOcrHeader(raw))
    expect(html).toMatch(/tm-doc-page-header/)
    expect(html).toMatch(/tm-doc-page-footer/)
  })

  it('keeps multi-line NIC crest as separate lines through relocate + wrap', () => {
    const raw = `${NIC_HEADER}\n\n${NIC_BODY}\n\n${NIC_FOOTER}`
    const relocated = relocateMisplacedOcrHeader(raw)
    const headerBlock = relocated.split(/\n\n/)[0] ?? ''
    expect(headerBlock.split('\n')).toEqual([
      'TANZANIA',
      'THE UNITED REPUBLIC OF TANZANIA',
      'MINISTRY OF FINANCE',
      'NATIONAL INSURANCE CORPORATION (NIC)',
      'SISI NDIYO BIMA',
    ])
    const html = wrapOcrPageRegionsHtml(relocated)
    expect(html).toContain(
      'TANZANIA<br>THE UNITED REPUBLIC OF TANZANIA<br>MINISTRY OF FINANCE<br>NATIONAL INSURANCE CORPORATION (NIC)<br>SISI NDIYO BIMA',
    )
    expect(html).not.toMatch(
      /tm-doc-page-header">TANZANIA THE UNITED REPUBLIC OF TANZANIA MINISTRY OF FINANCE/,
    )
  })

  it('collapses re-emitted POLICY NO + consideration clause (TAZA SS 7 page-1 shape)', () => {
    const opening =
      'In consideration of the insured having paid and the National Insurance Corporation of (T) Ltd (hereinafter called the Corporation) having received the premium (and/or additional premium) the Corporation agrees to indemnify or compensate the insured by payment.'
    const protection =
      'In consideration of the insured having paid and the National Insurance Corporation of (T) Ltd (hereinafter called the Corporation) having received the premium (and/or additional premium) the Corporation will pay an amount not exceeding the amount stipulated in the policy schedule per event for protection and removal of the car to the nearest repairer and the insured may give instruction for repairs to be executed without previous consent of the Corporation to an extent of but not exceeding the amount in the policy schedule, provided that a detailed estimate is first obtained and immediately forwarded and approved to the Corporation.'
    const raw = [
      NIC_HEADER,
      'CAR PROTECTOR INSURANCE POLICY',
      'POLICY NO.: IMIS/G/249667/258485/2026',
      'INSURED NAME: TBEA CO. LIMITED/',
      opening,
      'LOSS OR DAMAGE TO MOTOR CAR SECTION',
      'The Corporation will indemnify the Insured against loss or damage.',
      // glm-ocr re-emit mid/late page — note POLICY NO without the period after NO.
      'POLICY NO: IMIS/G/249667/258485/2026',
      protection,
      NIC_FOOTER,
    ].join('\n')

    const relocated = relocateMisplacedOcrHeader(raw)
    expect(relocated.match(/POLICY NO/gi)?.length).toBe(1)
    expect(relocated.match(/In consideration of the insured/g)?.length).toBe(1)
    expect(relocated).toContain(opening)
    expect(relocated).not.toContain('protection and removal of the car')
    expect(relocated.indexOf('TANZANIA')).toBeLessThan(relocated.indexOf('CAR PROTECTOR'))
  })

  it('merges vertical OCR bands in Y order and strips seam overlap', () => {
    const merged = mergeOcrPageBandTexts({
      header: NIC_HEADER,
      body: `${NIC_HEADER.split('\n').slice(-2).join('\n')}\n\n${NIC_BODY}`,
      footer: NIC_FOOTER,
    })
    expect(merged.indexOf('TANZANIA')).toBeLessThan(merged.indexOf('CAR PROTECTOR'))
    expect(merged.indexOf('CAR PROTECTOR')).toBeLessThan(merged.indexOf('NIC Insurance House'))
    expect(merged.match(/SISI NDIYO BIMA/g)?.length).toBe(1)

    const ranges = resolveOcrPageBandRanges(1000)
    expect(ranges.header[0]).toBe(0)
    expect(ranges.header[1]).toBeGreaterThan(100)
    expect(ranges.body[0]).toBeLessThan(ranges.header[1])
    expect(ranges.footer[1]).toBe(1000)
    expect(ranges.body[1]).toBeGreaterThan(ranges.footer[0])
  })
})
