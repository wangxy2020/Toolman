import { describe, expect, it } from 'vitest'
import {
  resolveDocumentPageCardMode,
  resolveDocumentPageCardView,
} from './document-page-card-view'
import type { DocumentPageState } from './document-page-types'

describe('document-page-card-view', () => {
  it('prefers translate mode when both armed flags are set', () => {
    expect(resolveDocumentPageCardMode(true, true)).toBe('translate')
    expect(resolveDocumentPageCardMode(true, false)).toBe('parse')
    expect(resolveDocumentPageCardMode(false, true)).toBe('translate')
  })

  it('shows Chinese when translate mode and page is done', () => {
    const page: DocumentPageState = {
      pageNumber: 1,
      sourceText: 'Hello',
      translatedText: '你好',
      parsedMarkdown: '<p>Hello</p>',
      status: 'done',
    }
    const view = resolveDocumentPageCardView(page, 'translate', true)
    expect(view.isTranslated).toBe(true)
    expect(view.displayText).toBe('你好')
    expect(view.showRich).toBe(false)
  })

  it('shows parse preview while translating until Chinese arrives', () => {
    const page: DocumentPageState = {
      pageNumber: 1,
      sourceText: 'Hello',
      translatedText: '',
      parsedMarkdown: '<p>Hello</p>',
      status: 'translating',
    }
    const view = resolveDocumentPageCardView(page, 'translate', true)
    expect(view.isTranslated).toBe(false)
    expect(view.isTranslating).toBe(true)
    expect(view.displayText).toContain('Hello')
  })

  it('shows parse markdown in parse mode even when Chinese exists', () => {
    const page: DocumentPageState = {
      pageNumber: 1,
      sourceText: 'Hello',
      translatedText: '你好',
      parsedMarkdown: '<p>Hello</p>',
      status: 'done',
    }
    const view = resolveDocumentPageCardView(page, 'parse', true)
    expect(view.isTranslated).toBe(false)
    expect(view.displayText).toContain('Hello')
  })

  it('keeps claim pipe tables on the shared block layout path (not rich HTML)', () => {
    const page: DocumentPageState = {
      pageNumber: 2,
      sourceText: 'Claim',
      translatedText: '',
      parsedMarkdown: [
        'We refer to the transport.',
        '1. Breakdown of the Claim',
        '|Claim Item|Original Invoice Amount (TZS)|Basis of Claim|Amount Claimed (TZS)|',
        '|Vehicle Detention|33,800,000.00|Based on 11 days|21,509,090.91|',
        '|Total Claim Excluding VAT| | |122,259,090.91|',
      ].join('\n'),
      status: 'parsed',
    }
    const view = resolveDocumentPageCardView(page, 'parse', true)
    expect(view.showRich).toBe(false)
    expect(view.fitTable).toBe(true)
    expect(view.displayText).toContain('Claim Item')
    expect(view.displayText).toContain('Vehicle Detention')
    expect(view.displayText).toContain('|')

    const light = resolveDocumentPageCardView(page, 'parse', false)
    expect(light.showRich).toBe(false)
    expect(light.displayText).toContain('Claim Item')
  })

  it('converts HTML claim tables to pipes for shared block layout', () => {
    const page: DocumentPageState = {
      pageNumber: 2,
      sourceText: 'Claim',
      translatedText: '',
      parsedMarkdown:
        '<p>We refer to the transport.</p><table><tr><th>Claim Item</th><th>Amount</th></tr><tr><td>Vehicle</td><td>1</td></tr></table>',
      status: 'parsed',
    }
    const light = resolveDocumentPageCardView(page, 'parse', false)
    expect(light.showRich).toBe(false)
    expect(light.displayText).not.toContain('<table')
    expect(light.displayText).toContain('|')
    expect(light.displayText).toContain('Claim Item')
    expect(light.displayText).toContain('We refer')
  })

  it('keeps prose 字号 when a letter page only embeds a small claim table', () => {
    const page: DocumentPageState = {
      pageNumber: 1,
      sourceText: 'Letter',
      translatedText: [
        '尊敬的先生：',
        '我方提及上述运输合同以及与现场进场延误有关的条款。承包商已于一月十二日将设备调遣至布科巴，并持续等待工作面开放。期间我方多次致函说明滞留原因与费用构成，请贵方予以关注。',
        '现就滞留费用及相关索赔说明如下，恳请贵方审核确认。后续我们将根据合同条款继续推进索赔与沟通，并在收到贵方意见后尽快补充证明材料。',
        '同时，我方保留根据合同主张其他合理费用的权利，包括但不限于额外运输、看管与延期成本。',
        '|索赔项目|金额|',
        '|---|---|',
        '|车辆滞留|21,509,090.91|',
      ].join('\n'),
      parsedMarkdown: '',
      status: 'done',
    }
    const view = resolveDocumentPageCardView(page, 'translate', true)
    expect(view.isTranslated).toBe(true)
    expect(view.displayText).toContain('|')
    expect(view.fitTable).toBe(false)
  })

  it('strips tm-doc-fit comments from parse and translate display text', () => {
    const comment =
      '<!-- tm-doc-fit fontSize="13" lineHeight="1.45" padding="12" scale="1" boxWidth="427" boxHeight="484" -->'
    const page: DocumentPageState = {
      pageNumber: 1,
      sourceText: 'Hello',
      translatedText: `${comment}\n\n你好，这是译文。`,
      parsedMarkdown: `${comment}\n\nDear Sirs,\nWe refer to the Contract.`,
      status: 'done',
    }
    const zh = resolveDocumentPageCardView(page, 'translate', true)
    expect(zh.displayText).toContain('你好')
    expect(zh.displayText).not.toContain('tm-doc-fit')
    expect(zh.displayText).not.toContain('boxWidth')

    const parse = resolveDocumentPageCardView(page, 'parse', true)
    expect(parse.displayText).toContain('Dear Sirs')
    expect(parse.displayText).not.toContain('tm-doc-fit')
    expect(parse.displayText).not.toContain('<!--')
  })

  it('does not wrap ordinary letter prose into a table', () => {
    const page: DocumentPageState = {
      pageNumber: 1,
      sourceText: 'Letter',
      translatedText: '',
      parsedMarkdown: [
        'Dear Sirs,',
        'We refer to the Contract and the delay in access to site.',
        '1. Background',
        'The Contractor mobilized equipment to Bukoba on 12 January.',
        '2. Request',
        'Accordingly we request your approval of the claim.',
      ].join('\n'),
      status: 'parsed',
    }
    const view = resolveDocumentPageCardView(page, 'parse', true)
    expect(view.displayText).not.toContain('<table')
    expect(view.fitTable).toBe(false)
  })
})
