import { describe, expect, it } from 'vitest'
import {
  collapseLongProseAndClauseLines,
  collapseRepeatedMultiLineBlocks,
  dedupeBodyAgainstRegions,
  isLongProsePrefixDuplicate,
  isTruncatedNumberedClauseDuplicate,
} from './ocr-page-region-dedupe.js'

const CONSIDERATION_FULL =
  'In consideration of the insured having paid and the National Insurance Corporation of (T) Ltd (hereinafter called the Corporation) having received the premium (and/or additional premium) the Corporation will pay an amount not exceeding the amount stipulated in the policy schedule per event for protection and removal of the car to the nearest repairer and the insured may give instruction for repairs to be executed without previous consent of the Corporation to an extent of but not exceeding the amount in the policy schedule, provided that a detailed estimate is first obtained and immediately forwarded and approved to the Corporation.'

const CONSIDERATION_TRUNCATED =
  'In consideration of the insured having paid and the National Insurance Corporation of (T) Ltd (hereinafter called the Corporation) having received the premium (and/or additional premium) the Corporation will pay an amount not exceeding the amount stipulated in the policy schedule per event for protection and removal of the car to the nearest repairer and the insured may give instruction for repairs to be executed without previous consent of the Corporation to an extent of but not exceeding the amount in the policy schedule, provided that a detailed estimate is first obtained and immediately forwarded and approved to the Corporati'

const III_FULL =
  'iii) In respect of each and every occurrence giving rise to a claim under this section the insured shall bear the first amount specified in the policy schedule.'

const III_TRUNCATED =
  'iii) In respect of each and every occurrence giving rise to a claim under this section the ins'

const CONSIDERATION_INDEMNIFY =
  'In consideration of the insured having paid and the National Insurance Corporation of (T) Ltd (hereinafter called the Corporation) having received the premium (and/or additional premium) the Corporation agrees to indemnify or compensate the insured by payment or at the option of the Corporation by repair reinstatement or replacement against loss damage liability or expense happening during the period of insurance and as otherwise provided under the within sections up to the sum insured, limit of indemnity, compensation and other amounts specified.'

describe('isLongProsePrefixDuplicate', () => {
  it('detects truncated vs full consideration variants', () => {
    expect(isLongProsePrefixDuplicate(CONSIDERATION_FULL, CONSIDERATION_TRUNCATED)).toBe(true)
    expect(isLongProsePrefixDuplicate(CONSIDERATION_TRUNCATED, CONSIDERATION_FULL)).toBe(true)
  })

  it('keeps distinct In consideration clauses that only share a boilerplate opener', () => {
    expect(isLongProsePrefixDuplicate(CONSIDERATION_FULL, CONSIDERATION_INDEMNIFY)).toBe(false)
  })
})

describe('isTruncatedNumberedClauseDuplicate', () => {
  it('detects truncated iii) re-emits', () => {
    expect(isTruncatedNumberedClauseDuplicate(III_FULL, III_TRUNCATED)).toBe(true)
    expect(isTruncatedNumberedClauseDuplicate(III_TRUNCATED, III_FULL)).toBe(true)
  })
})

describe('collapseLongProseAndClauseLines', () => {
  it('drops a truncated In consideration re-emit (adjacent)', () => {
    const text = [CONSIDERATION_FULL, CONSIDERATION_TRUNCATED].join('\n')
    const collapsed = collapseLongProseAndClauseLines(text)
    expect(collapsed.match(/In consideration of the insured/g)?.length).toBe(1)
    expect(collapsed).toContain('approved to the Corporation.')
    expect(collapsed).not.toContain('approved to the Corporati\n')
  })

  it('drops truncated iii) re-emits', () => {
    const text = [III_FULL, 'Some other clause text here that is unrelated.', III_TRUNCATED].join('\n')
    const collapsed = collapseLongProseAndClauseLines(text)
    expect(collapsed.match(/iii\)/gi)?.length).toBe(1)
    expect(collapsed).toContain('shall bear the first amount')
    expect(collapsed).not.toMatch(/the ins$/)
  })

  it('collapses multi-page-style long-prose prefix dups with intervening lines', () => {
    const pageBody = [
      'LOSS OR DAMAGE TO MOTOR CAR SECTION',
      CONSIDERATION_FULL,
      'The Corporation will indemnify the Insured against loss or damage to the Motor Car.',
      CONSIDERATION_TRUNCATED,
      III_TRUNCATED,
      III_FULL,
    ].join('\n')
    const collapsed = collapseLongProseAndClauseLines(pageBody)
    expect(collapsed.match(/In consideration of the insured/g)?.length).toBe(1)
    expect(collapsed.match(/iii\)/gi)?.length).toBe(1)
    expect(collapsed).toContain('approved to the Corporation.')
    expect(collapsed).toContain('shall bear the first amount')
  })
})

describe('dedupeBodyAgainstRegions', () => {
  it('collapses In consideration duplicate + truncated variant page-wide', () => {
    const body = [
      'CAR PROTECTOR INSURANCE POLICY',
      CONSIDERATION_FULL,
      'LOSS OR DAMAGE TO MOTOR CAR SECTION',
      CONSIDERATION_TRUNCATED,
      III_FULL,
      III_TRUNCATED,
    ].join('\n\n')
    const deduped = dedupeBodyAgainstRegions(body, '', '')
    expect(deduped.match(/In consideration of the insured/g)?.length).toBe(1)
    expect(deduped.match(/iii\)/gi)?.length).toBe(1)
    expect(deduped).toContain('approved to the Corporation.')
  })

  it('applies the same long-prose prefix collapse on later pages (not page-1 only)', () => {
    const page2 = [
      'LIABILITY TO THIRD PARTIES SECTION',
      CONSIDERATION_FULL,
      'Provided that the Corporation shall not be liable.',
      CONSIDERATION_FULL.slice(0, 220),
    ].join('\n')
    const deduped = dedupeBodyAgainstRegions(page2, '', 'NIC Insurance House\nDar es Salaam')
    expect(deduped.match(/In consideration of the insured/g)?.length).toBe(1)
  })
})

describe('collapseRepeatedMultiLineBlocks', () => {
  it('keeps longer adjacent copy when truncated appears first', () => {
    const text = [CONSIDERATION_TRUNCATED, CONSIDERATION_FULL].join('\n\n')
    const collapsed = collapseRepeatedMultiLineBlocks(text)
    expect(collapsed.match(/In consideration of the insured/g)?.length).toBe(1)
    expect(collapsed).toContain('approved to the Corporation.')
  })
})
