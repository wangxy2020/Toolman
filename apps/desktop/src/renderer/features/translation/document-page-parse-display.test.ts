import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { buildTranslationDisplayBlocks } from './translation-display-blocks'
import { resolveParseDisplayContent } from './document-page-parse-display'
import { sanitizeParsePreviewContent } from './translation-page-source-quality'

const PROSE = [
  'We refer to the transport of the transformer to the Bukoba substation.',
  'The Contractor incurred detention costs while awaiting access to site.',
].join('\n')

const HEADERS = '|Claim Item|Original Invoice Amount (TZS)|Basis of Claim|Amount Claimed (TZS)|'

/** ODL jams the whole claim table on one line; a lone empty cell separates rows. */
const JAMMED_CLAIM_PAGE = [
  PROSE,
  '1. Breakdown of the Claim',
  `${HEADERS} |---|---|---|---| |Vehicle Detention|33,800,000.00|Based on 11 days of invoices|21,509,090.91| |Empty Trailer to Bukoba|36,400,000.00|Claimed in full|36,400,000.00| |Empty Demobilisation of Trailer|29,900,000.00|50% claimed|14,950,000.00| |Total Claim Excluding VAT| | |122,259,090.91|`,
  'Accordingly we request TANESCO to approve the claim.',
].join('\n')

function display(raw: string) {
  const { text, markdown } = sanitizeParsePreviewContent(raw, raw)
  return resolveParseDisplayContent(text, markdown, raw, raw)
}

/** Parse preview must layout like translate: blocks, not premature HTML tables. */
function expectParseLikeTranslate(displayMarkdown: string) {
  expect(displayMarkdown).not.toContain('<table')
  expect(displayMarkdown).not.toContain('<td')
  const blocks = buildTranslationDisplayBlocks(displayMarkdown)
  expect(blocks.some((block) => block.type === 'paragraph' || block.type === 'heading')).toBe(true)
  const table = blocks.find((block) => block.type === 'table')
  expect(table?.type === 'table' && table.headers.length >= 2 && table.rows.length >= 1).toBe(true)
  return { blocks, table }
}

describe('resolveParseDisplayContent — OCR letterhead order', () => {
  const header = [
    'TANZANIA',
    'THE UNITED REPUBLIC OF TANZANIA',
    'MINISTRY OF FINANCE',
    'NATIONAL INSURANCE CORPORATION (NIC)',
    'SISI NDIYO BIMA',
  ].join('\n')
  const footer = [
    'NIC Insurance House',
    'Samora Avenue / Pamba Road',
    'P.O. Box 9264',
    'Dar es Salaam, Tanzania',
    'Tel: +255 22 2113823',
    'Email: info@nictanzania.co.tz',
    'ISO Certified 9001:2015',
  ].join('\n')
  const body = 'CAR PROTECTOR POLICY\n\nWhereas the Insured has applied to the Corporation.'

  it('moves a trailing NIC letterhead to the top of plain OCR text', () => {
    const { displayPlain } = resolveParseDisplayContent(
      `${body}\n\n${header}`,
      `${body}\n\n${header}`,
      `${body}\n\n${header}`,
      `${body}\n\n${header}`,
    )
    expect(displayPlain.startsWith('TANZANIA')).toBe(true)
    expect(displayPlain.indexOf('TANZANIA')).toBeLessThan(displayPlain.indexOf('CAR PROTECTOR'))
  })

  it('keeps SISI with the crest after reflow and marks gray regions in markdown', () => {
    const raw = `${body}\n\n${header}\n${footer}`
    const { displayPlain, displayMarkdown } = resolveParseDisplayContent(raw, raw, raw, raw)
    expect(displayPlain.indexOf('SISI NDIYO BIMA')).toBeLessThan(displayPlain.indexOf('CAR PROTECTOR'))
    expect(displayPlain.indexOf('CAR PROTECTOR')).toBeLessThan(
      displayPlain.indexOf('NIC Insurance House'),
    )
    expect(displayMarkdown).toContain('class="tm-doc-page-header"')
    expect(displayMarkdown).toContain('class="tm-doc-page-footer"')
    const blocks = buildTranslationDisplayBlocks(displayPlain)
    expect(blocks[0]?.type).toBe('page-header')
    expect(blocks.some((block) => block.type === 'page-footer')).toBe(true)
    expect(blocks.some((block) => block.type === 'page-header' && block.text.includes('SISI'))).toBe(
      true,
    )
  })

  it('does not render the same crest twice via HTML peel vs re-segment', () => {
    const raw = `${header}\n\n${body}\n\n${footer}`
    const { displayMarkdown } = resolveParseDisplayContent(raw, raw, raw, raw)
    const blocks = buildTranslationDisplayBlocks(displayMarkdown)
    const headerBlocks = blocks.filter((block) => block.type === 'page-header')
    expect(headerBlocks).toHaveLength(1)
    expect(headerBlocks[0]?.type === 'page-header' && headerBlocks[0].text).toContain('SISI NDIYO BIMA')
    const bodyText = blocks
      .filter((block) => block.type === 'paragraph' || block.type === 'heading')
      .map((block) => ('text' in block ? block.text : ''))
      .join('\n')
    expect(bodyText).not.toContain('SISI NDIYO BIMA')
    expect(bodyText).not.toContain('TANZANIA')
    expect(displayMarkdown.match(/SISI NDIYO BIMA/g)?.length).toBe(1)
  })

  it('relocates single-newline OCR letterhead+footer into header/body/footer blocks', () => {
    const raw = [body.replace(/\n\n/g, '\n'), header, footer].join('\n')
    const { displayPlain } = resolveParseDisplayContent(raw, raw, raw, raw)
    const blocks = buildTranslationDisplayBlocks(displayPlain)
    expect(blocks[0]?.type).toBe('page-header')
    expect(blocks[blocks.length - 1]?.type).toBe('page-footer')
    expect(displayPlain.indexOf('TANZANIA')).toBeLessThan(displayPlain.indexOf('CAR PROTECTOR'))
  })

  it('keeps multi-line NIC crest through relocate/wrap and consensus re-entry', () => {
    const raw = `${header}\n\n${body}\n\n${footer}`
    const first = resolveParseDisplayContent(raw, raw, raw, raw)
    expect(first.displayMarkdown).toContain(
      'TANZANIA<br>THE UNITED REPUBLIC OF TANZANIA<br>MINISTRY OF FINANCE<br>NATIONAL INSURANCE CORPORATION (NIC)<br>SISI NDIYO BIMA',
    )
    // Consensus re-wrap feeds parsedMarkdown back as rawMarkdown — must not
    // collapse crest <br> into one spaced line (coalescePipeTableLines bug).
    const second = resolveParseDisplayContent(
      first.displayPlain,
      first.displayMarkdown,
      first.displayPlain,
      first.displayMarkdown,
    )
    expect(second.displayMarkdown).toContain(
      'TANZANIA<br>THE UNITED REPUBLIC OF TANZANIA<br>MINISTRY OF FINANCE<br>NATIONAL INSURANCE CORPORATION (NIC)<br>SISI NDIYO BIMA',
    )
    expect(second.displayMarkdown).not.toMatch(
      /tm-doc-page-header">TANZANIA THE UNITED REPUBLIC OF TANZANIA MINISTRY OF FINANCE/,
    )
    const blocks = buildTranslationDisplayBlocks(second.displayMarkdown)
    const headerBlock = blocks.find((block) => block.type === 'page-header')
    expect(headerBlock?.type === 'page-header' && headerBlock.text.split('\n')).toEqual([
      'TANZANIA',
      'THE UNITED REPUBLIC OF TANZANIA',
      'MINISTRY OF FINANCE',
      'NATIONAL INSURANCE CORPORATION (NIC)',
      'SISI NDIYO BIMA',
    ])
  })

  it('collapses duplicated POLICY NO + consideration on parse display', () => {
    const opening =
      'In consideration of the insured having paid and the National Insurance Corporation of (T) Ltd (hereinafter called the Corporation) having received the premium (and/or additional premium) the Corporation agrees to indemnify or compensate the insured by payment.'
    const protection =
      'In consideration of the insured having paid and the National Insurance Corporation of (T) Ltd (hereinafter called the Corporation) having received the premium (and/or additional premium) the Corporation will pay an amount not exceeding the amount stipulated in the policy schedule per event for protection and removal of the car to the nearest repairer and the insured may give instruction for repairs to be executed without previous consent of the Corporation to an extent of but not exceeding the amount in the policy.'
    const raw = [
      header,
      'CAR PROTECTOR INSURANCE POLICY',
      'POLICY NO.: IMIS/G/249667/258485/2026',
      'INSURED NAME: TBEA CO. LIMITED/',
      opening,
      'LOSS OR DAMAGE TO MOTOR CAR SECTION',
      'POLICY NO: IMIS/G/249667/258485/2026',
      protection,
      footer,
    ].join('\n')
    const { displayPlain, displayMarkdown } = resolveParseDisplayContent(raw, raw, raw, raw)
    expect(displayPlain.match(/POLICY NO/gi)?.length).toBe(1)
    expect(displayPlain.match(/In consideration of the insured/g)?.length).toBe(1)
    expect(displayMarkdown.match(/POLICY NO/gi)?.length).toBe(1)
    expect(displayPlain).not.toContain('protection and removal of the car')
  })

  it('collapses truncated In consideration + iii) re-emits on parse display', () => {
    const full =
      'In consideration of the insured having paid and the National Insurance Corporation of (T) Ltd (hereinafter called the Corporation) having received the premium (and/or additional premium) the Corporation will pay an amount not exceeding the amount stipulated in the policy schedule per event for protection and removal of the car to the nearest repairer and the insured may give instruction for repairs to be executed without previous consent of the Corporation to an extent of but not exceeding the amount in the policy schedule, provided that a detailed estimate is first obtained and immediately forwarded and approved to the Corporation.'
    const truncated = `${full.slice(0, 240)}`
    const iiiFull =
      'iii) In respect of each and every occurrence giving rise to a claim under this section the insured shall bear the first amount specified in the policy schedule.'
    const iiiTrunc = 'iii) In respect of each and every occurrence giving rise to a claim under this section the ins'
    const raw = [
      header,
      'CAR PROTECTOR INSURANCE POLICY',
      full,
      'LOSS OR DAMAGE TO MOTOR CAR SECTION',
      truncated,
      iiiFull,
      iiiTrunc,
      footer,
    ].join('\n')
    const { displayPlain } = resolveParseDisplayContent(raw, raw, raw, raw)
    expect(displayPlain.match(/In consideration of the insured/g)?.length).toBe(1)
    expect(displayPlain.match(/iii\)/gi)?.length).toBe(1)
    expect(displayPlain).toContain('approved to the Corporation.')
  })
})

describe('parse display alignment', () => {
  it('does not force center on page header/footer (PDF geometry owns alignment)', () => {
    const themePath = join(
      dirname(fileURLToPath(import.meta.url)),
      '../../styles/theme.css',
    )
    const css = readFileSync(themePath, 'utf8')
    expect(css).toContain('.tm-doc-page-header')
    expect(css).toContain('text-align: inherit')
    expect(css).not.toContain('.tm-translation-doc-page-heading--banner')
    expect(css).toContain('.tm-translation-doc-page-card-text--geometry')
    expect(css).toContain('.tm-translation-doc-layout-block--center')
  })
})

describe('resolveParseDisplayContent — claim letter pages', () => {
  it('keeps prose, heading and claim grid for a jammed one-line pipe table (same as translate)', () => {
    const { displayMarkdown, displayPlain } = display(JAMMED_CLAIM_PAGE)
    expect(displayMarkdown).toContain('We refer to the transport of the transformer')
    expect(displayMarkdown).toContain('1. Breakdown of the Claim')
    expect(displayMarkdown).toContain('Accordingly we request TANESCO')
    const { table } = expectParseLikeTranslate(displayMarkdown)
    if (table?.type === 'table') {
      expect(table.headers[0]).toContain('Claim Item')
      expect(table.rows.some((row) => row[0]?.includes('Empty Trailer to Bukoba'))).toBe(true)
      expect(table.rows.some((row) => row[0]?.includes('Total Claim'))).toBe(true)
    }
    expect(displayPlain).toContain('Bukoba substation')
  })

  it('keeps prose around a separator-less multi-line pipe table', () => {
    const raw = [
      PROSE,
      '1. Breakdown of the Claim',
      HEADERS,
      '|Vehicle Detention|33,800,000.00|Based on 11 days|21,509,090.91|',
      '|Total Claim Excluding VAT| | |122,259,090.91|',
    ].join('\n')
    const { displayMarkdown } = display(raw)
    expect(displayMarkdown).toContain('We refer to the transport')
    expect(displayMarkdown).toContain('1. Breakdown of the Claim')
    expectParseLikeTranslate(displayMarkdown)
  })

  it('keeps every body row of a multi-line GFM table with an empty-cell row', () => {
    const raw = [
      PROSE,
      '| Claim Item | Original Invoice Amount (TZS) | Basis of Claim | Amount Claimed (TZS) |',
      '| --- | --- | --- | --- |',
      '|Vehicle Detention|33,800,000.00|Based on 11 days|21,509,090.91|',
      '|Empty Trailer to Bukoba|36,400,000.00|Claimed in full|36,400,000.00|',
      '|Total Claim Excluding VAT| | |122,259,090.91|',
    ].join('\n')
    const { displayMarkdown } = display(raw)
    expect(displayMarkdown).toContain('We refer to the transport')
    const { table } = expectParseLikeTranslate(displayMarkdown)
    if (table?.type === 'table') {
      expect(table.rows).toHaveLength(3)
    }
  })

  it('keeps letter paragraphs outside the claim table for block layout', () => {
    const raw = [
      'Dear Sirs,',
      'We refer to the Contract.',
      '',
      '|Claim Item|Original Invoice Amount (TZS)|Basis of Claim|Amount Claimed (TZS)|',
      '|---|---|---|---|',
      '|In our letter No. 2026045 dated 17 July 2026, we requested TANESCO to complete payment or obtain exemption by 18 July 2026.|',
      '|Through letters No. 2026047 and No. 2026048, we further notified TANESCO of the continuing vehicle detention.|',
      '|Vehicle Standby Charges|33,800,000.00|Daily rate for 7 days|21,509,090.91|',
      '|Total Claim Excluding VAT| | |122,259,090.91|',
    ].join('\n')
    const { displayMarkdown } = display(raw)
    const { blocks, table } = expectParseLikeTranslate(displayMarkdown)
    expect(blocks.some((block) => block.type !== 'table' && 'text' in block && block.text.includes('In our letter'))).toBe(
      true,
    )
    if (table?.type === 'table') {
      expect(table.rows.every((row) => !/In our letter|Through letters/i.test(row[0] ?? ''))).toBe(true)
      expect(table.rows.some((row) => row[0]?.includes('Vehicle Standby'))).toBe(true)
    }
  })

  it('keeps a real ODL claim page: flattens 1-col letterhead, preserves 4-col pipes for blocks', () => {
    const raw = [
      '|No.189, Beijing South Road, Changji City, Xinjiang, China<br><br>Mobile: +255 758 599 766|',
      '|---|',
      '',
      'Email: lanbei1002@163.com',
      '',
      'In our letter No. 2026045 dated 17 July 2026, we requested TANESCO to complete payment.',
      '',
      '# 1. Breakdown of the Claim',
      '',
      'All amounts below are in Tanzanian shillings (TZS) and exclude VAT.',
      '',
      '|Claim Item|Original Invoice<br>Amount (TZS)|Basis of Claim|Amount Claimed<br>(TZS)|',
      '|---|---|---|---|',
      '|Vehicle Standby Charges<br>(Standing Time)|33,800,000.00|Daily rate derived from the<br>invoiced total for 11 days.|21,509,090.91|',
      '|Empty Demobilisation of Trailer|36,400,000.00|Claimed in full.|36,400,000.00|',
      '|Total Claim Excluding VAT| | |122,259,090.91|',
    ].join('\n')
    const { displayMarkdown } = display(raw)
    expect(displayMarkdown).toContain('No.189, Beijing South Road')
    expect(displayMarkdown).toContain('1. Breakdown of the Claim')
    // Letterhead must not leak as a 1-col GFM stub.
    expect(displayMarkdown).not.toMatch(/\|No\.189/)
    expect(displayMarkdown.split('|Claim Item')[0]).not.toContain('|---')
    const { table } = expectParseLikeTranslate(displayMarkdown)
    if (table?.type === 'table') {
      expect(table.headers[0]).toContain('Claim Item')
      expect(table.rows.some((row) => /Vehicle Standby/i.test(row[0] ?? ''))).toBe(true)
      expect(table.rows.some((row) => /Total Claim/i.test(row[0] ?? ''))).toBe(true)
    }
  })

  it('converts an HTML claim table to pipes when re-sanitizing a cached preview', () => {
    const html =
      `<p>${PROSE.split('\n')[0]}</p><h2>1. Breakdown of the Claim</h2>` +
      '<table><tr><th>Claim Item</th><th>Original Invoice Amount (TZS)</th><th>Basis of Claim</th><th>Amount Claimed (TZS)</th></tr>' +
      '<tr><td>Vehicle Detention</td><td>33,800,000.00</td><td>Based on 11 days</td><td>21,509,090.91</td></tr>' +
      '<tr><td>Total Claim Excluding VAT</td><td></td><td></td><td>122,259,090.91</td></tr></table>'
    const sanitized = sanitizeParsePreviewContent(html, html)
    expect(sanitized.markdown).toContain('<table')
    const { displayMarkdown } = resolveParseDisplayContent(sanitized.text, sanitized.markdown, html, html)
    expect(displayMarkdown).toContain('Bukoba')
    expect(displayMarkdown).toContain('1. Breakdown of the Claim')
    expect(displayMarkdown).toContain('|Claim Item|Original Invoice Amount (TZS)|Basis of Claim|Amount Claimed (TZS)|')
    expect(displayMarkdown).toContain('|Vehicle Detention|')
    expect(displayMarkdown).not.toContain('<table')
    const { table } = expectParseLikeTranslate(displayMarkdown)
    expect(table?.type === 'table' && table.headers).toHaveLength(4)
  })

  it('keeps single-cell letter paragraphs when converting an HTML claim table to pipes', () => {
    const html = [
      '<p>Dear Sirs, we write regarding the Contract and the delay in access to the Bukoba site for your urgent review and confirmation.</p>',
      '<table>',
      '<tr><td>We refer to the transport of the transformer to Bukoba site.</td></tr>',
      '<tr><th>Claim Item</th><th>Amount Claimed (TZS)</th></tr>',
      '<tr><td>Vehicle Detention</td><td>21,509,090.91</td></tr>',
      '<tr><td>Empty Trailer to Bukoba</td><td>36,400,000.00</td></tr>',
      '<tr><td>Total Claim Excluding VAT</td><td>122,259,090.91</td></tr>',
      '<tr><td>Accordingly we request TANESCO to review and confirm this claim.</td></tr>',
      '</table>',
    ].join('')
    const { displayMarkdown } = resolveParseDisplayContent(html, html, html, html)
    expect(displayMarkdown).toContain('Dear Sirs')
    expect(displayMarkdown).toContain('We refer to the transport')
    expect(displayMarkdown).toContain('Accordingly we request TANESCO')
    expect(displayMarkdown).toContain('|Claim Item|Amount Claimed (TZS)|')
    expect(displayMarkdown).toContain('|Vehicle Detention|')
    expect(displayMarkdown).not.toContain('<table')
  })
})
