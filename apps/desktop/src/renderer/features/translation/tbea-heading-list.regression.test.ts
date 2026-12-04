import { describe, expect, it } from 'vitest'
import {
  buildTranslationDisplayBlocks,
  listItemsNestUnderNumberedSection,
  resolveTranslationListItemDepth,
} from './translation-display-blocks'
import {
  looksLikeTranslationListItem,
  looksLikeTranslationSectionHeading,
} from './translation-paragraphs'

describe('TBEA claim letter heading vs nested list', () => {
  it('classifies section 3 as a heading, not a list item', () => {
    expect(looksLikeTranslationSectionHeading('3. Request for Confirmation and Payment')).toBe(
      true,
    )
    expect(looksLikeTranslationListItem('3. Request for Confirmation and Payment')).toBe(false)
  })

  it('still treats trailing-period and bulleted section titles as headings', () => {
    expect(looksLikeTranslationSectionHeading('3. Request for Confirmation and Payment.')).toBe(
      true,
    )
    expect(looksLikeTranslationListItem('3. Request for Confirmation and Payment.')).toBe(false)
    expect(looksLikeTranslationSectionHeading('- 3. Request for Confirmation and Payment')).toBe(
      true,
    )
    expect(looksLikeTranslationListItem('- 3. Request for Confirmation and Payment')).toBe(false)
  })

  it('keeps long money lines as list items', () => {
    expect(
      looksLikeTranslationListItem(
        '1. Rigging Charges for Installation of Transformers and Accessories at Site: TZS 23,000,000.00',
      ),
    ).toBe(true)
    expect(
      looksLikeTranslationSectionHeading(
        '1. Rigging Charges for Installation of Transformers and Accessories at Site: TZS 23,000,000.00',
      ),
    ).toBe(false)
  })

  it('emits heading 3 separate from nested 1/2 list with indent depth', () => {
    const blocks = buildTranslationDisplayBlocks(
      [
        '2. Calculation and Scope of the Claim',
        'The total claim amount is calculated as follows:',
        '1. Rigging Charges for Installation of Transformers and Accessories at Site: TZS 23,000,000.00',
        '2. Rigging Charges for Installation of Transformers and Accessories at Site: TZS 23,000,000.00',
        '3. Request for Confirmation and Payment.',
        'We kindly request your confirmation of the above claim amount.',
        'Please arrange for the payment at your earliest convenience.',
      ].join('\n'),
    )
    expect(
      blocks.some(
        (block) =>
          block.type === 'heading' && block.text.includes('Request for Confirmation and Payment'),
      ),
    ).toBe(true)
    expect(
      blocks.some(
        (block) =>
          block.type === 'list' &&
          block.items.some((item) => item.includes('Request for Confirmation')),
      ),
    ).toBe(false)

    const listIndex = blocks.findIndex((block) => block.type === 'list')
    expect(listIndex).toBeGreaterThan(0)
    expect(listItemsNestUnderNumberedSection(blocks, listIndex)).toBe(true)
    const list = blocks[listIndex]
    expect(list?.type).toBe('list')
    if (list?.type === 'list') {
      expect(
        resolveTranslationListItemDepth(list.items[0]!, { nestArabicUnderSection: true }),
      ).toBe(1)
      expect(
        resolveTranslationListItemDepth(list.items[1]!, { nestArabicUnderSection: true }),
      ).toBe(1)
    }
  })
})
