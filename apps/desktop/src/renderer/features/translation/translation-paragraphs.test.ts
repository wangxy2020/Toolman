import { describe, expect, it } from 'vitest'
import {
  reflowTranslationDisplayLines,
  splitContrastParagraphs,
  splitTranslationDisplayParagraphs,
  withHtmlTextLineBreaks,
  withMarkdownHardLineBreaks,
} from './translation-paragraphs'

describe('splitTranslationDisplayParagraphs', () => {
  it('collapses triple newlines and splits on a paragraph gap', () => {
    expect(splitTranslationDisplayParagraphs('A\n\n\n\nB')).toEqual(['A', 'B'])
  })

  it('splits lettered list items into their own paragraphs', () => {
    const parts = splitTranslationDisplayParagraphs('标题\na) 第一条\nb) 第二条')
    expect(parts[0]).toBe('标题')
    expect(parts.some((part) => part.startsWith('a)'))).toBe(true)
    expect(parts.some((part) => part.startsWith('b)'))).toBe(true)
  })

  it('reflows wrapped body lines so the paragraph can fill the page width', () => {
    expect(
      splitTranslationDisplayParagraphs(
        '我方提及上述项目，并希望贵方注意以下\n事项。我们正在等待相关文件以便完成\n本次移交工作。',
      ),
    ).toEqual(['我方提及上述项目，并希望贵方注意以下事项。我们正在等待相关文件以便完成本次移交工作。'])
  })

  it('starts 我方提及 on its own paragraph after a glued 主题 line', () => {
    const parts = splitTranslationDisplayParagraphs(
      '主题：关于 400 kV 输电线路的验收证书申请通知及剩余停电依赖性工程的停电安排请求我方提及上述项目以及合同的相关条款。',
    )
    expect(parts[0]).toMatch(/^主题：/)
    expect(parts[0]).not.toContain('我方提及')
    expect(parts.some((part) => part.startsWith('我方提及'))).toBe(true)
  })

  it('does not mash capital-start English paragraphs when periods are missing', () => {
    const parts = splitTranslationDisplayParagraphs(
      [
        'The Employer will obtain the tax exemption certificates for the Contractor',
        'Payment will be made according to the agreed milestone schedule',
        'Work schedules for the contract period will be finalized later',
      ].join('\n'),
    )
    expect(parts.length).toBeGreaterThanOrEqual(3)
  })

  it('does not mash long CJK paragraphs when sentence punctuation is missing', () => {
    const parts = splitTranslationDisplayParagraphs(
      [
        '雇主将为承包商取得免税证明并配合办理相关手续',
        '付款将按照双方同意的里程碑计划执行并及时结算',
        '合同期内的施工进度计划将在后续会议中最终确认',
      ].join('\n'),
    )
    expect(parts.length).toBeGreaterThanOrEqual(2)
  })

  it('does not treat date or quantity wraps as list headings', () => {
    const parts = splitTranslationDisplayParagraphs(
      [
        'The meeting was held on',
        '5 September 2026 by the parties present.',
        'The contractor shall supply',
        '10 copies of the drawings to the engineer.',
      ].join('\n'),
    )
    expect(parts.some((part) => /^5 September/.test(part))).toBe(false)
    expect(parts.some((part) => /^10 copies/.test(part))).toBe(false)
    expect(parts.join(' ')).toContain('5 September 2026')
    expect(parts.join(' ')).toContain('10 copies of the drawings')
  })

  it('splits roman-numeral negotiation items into separate paragraphs', () => {
    const parts = splitTranslationDisplayParagraphs(
      [
        '3 DISCUSSION ON ISSUES OF NEGOTIATION',
        'i. Power of Attorney: It was agreed that POA is provided.',
        'ii. Performance Security: It was agreed that performance security will be issued.',
        'iii. Environmental and Social Security: It was agreed that the ES security shall be issued.',
        'iv. Sub-contractor: It was confirmed that local sub-contractors may be used.',
      ].join('\n'),
    )
    expect(parts.length).toBeGreaterThanOrEqual(4)
    expect(parts.some((part) => /^i\./i.test(part))).toBe(true)
    expect(parts.some((part) => /^ii\./i.test(part))).toBe(true)
    expect(parts.some((part) => /^iii\./i.test(part))).toBe(true)
    expect(parts.some((part) => /^iv\./i.test(part))).toBe(true)
  })

  it('unpacks glued roman-numeral items from a single OCR line', () => {
    const parts = splitTranslationDisplayParagraphs(
      '1 Power of Attorney: It was agreed that POA is provided to present the company. ii Performance Security: It was agreed that performance security will be issued. iii Environmental and Social Security: It was agreed that the ES security shall be issued.',
    )
    expect(parts.length).toBeGreaterThanOrEqual(3)
    expect(parts.some((part) => /\bii\b/i.test(part) && /Performance Security/i.test(part))).toBe(
      true,
    )
    expect(parts.some((part) => /\biii\b/i.test(part) && /Environmental/i.test(part))).toBe(true)
  })
})

describe('reflowTranslationDisplayLines', () => {
  it('keeps letter-head lines on their own rows', () => {
    expect(
      reflowTranslationDisplayLines(
        ['TBEA', 'No. 23, Chang\'an Road', '8th Sept 2026', 'Dear Sir,'].join('\n'),
      ),
    ).toBe(['TBEA', "No. 23, Chang'an Road", '8th Sept 2026', '', 'Dear Sir,'].join('\n'))
  })

  it('merges ODL one-token-per-line title pages into readable prose', () => {
    const fragmented = [
      '■',
      'EPC/TURNKEY',
      'FORM',
      'OF',
      'AGREEMENT',
      'FOR',
      'THE',
      'AWARD',
      'OF',
      'EPC',
      '/',
      'TURNKEY',
      'PROJECTS',
      'PROJECT:',
      'THE',
      'KABANGA',
      'NICKEL',
      'PROJECT',
      'LOCATED',
      'IN',
      'THE',
      'NGARA',
      'DISTRICT',
      'EMPLOYER:',
      'TEMBO',
      'NICKEL',
      'CORPORATION',
      'LIMITED',
    ].join('\n')
    const reflowed = reflowTranslationDisplayLines(fragmented)
    expect(reflowed).toContain('EPC/TURNKEY FORM OF AGREEMENT')
    expect(reflowed).toContain('PROJECT: THE KABANGA NICKEL PROJECT')
    expect(reflowed).toContain('EMPLOYER: TEMBO NICKEL CORPORATION LIMITED')
    expect(reflowed.split('\n').length).toBeLessThan(10)
    expect(reflowed).not.toMatch(/^■/m)
  })

  it('keeps distinct outline levels on separate lines', () => {
    const outline = [
      '1. Scope of the Works and the obligations of the Contractor under this Agreement',
      '1.1 The Contractor shall carry out the Works in accordance with the Contract',
      '(a) design and engineering of the plant and equipment',
      '(b) procurement and delivery to the Site',
      'i. inspection and testing at the manufacturer premises',
      '1.1.1 Samples shall be approved by the Engineer',
      '1.2 The Employer shall give access to the Site',
    ].join('\n')
    const lines = reflowTranslationDisplayLines(outline)
      .split('\n')
      .filter((line) => line.trim())
    expect(lines).toEqual(outline.split('\n'))
  })

  it('puts CAR PROTECTOR title above POLICY NO and joins the number on one line', () => {
    const lines = reflowTranslationDisplayLines(
      [
        'POLICY NO :',
        '100/800/1/000757/2025',
        'CAR PROTECTOR INSURANCE POLICY',
        'INSURED NAME: TANZANIA ZOOLOGICAL ASSOCIATION (TAZA)',
      ].join('\n'),
    )
      .split('\n')
      .filter((line) => line.trim())
    expect(lines[0]).toMatch(/CAR PROTECTOR INSURANCE POLICY/i)
    expect(lines[1]).toMatch(/POLICY NO/i)
    expect(lines[1]).toMatch(/100\/800\/1\/000757\/2025/)
    expect(lines.some((line) => /^INSURED NAME/i.test(line))).toBe(true)
  })

  it('zips two-column POLICY NO / INSURED NAME dumps into two rows', () => {
    const lines = reflowTranslationDisplayLines(
      [
        'POLICY NO:',
        'INSURED NAME:',
        'IMIS/G/249667/258485/2026',
        'TBEA CO. LIMITED /',
      ].join('\n'),
    )
      .split('\n')
      .filter((line) => line.trim())
    expect(lines).toEqual([
      'POLICY NO: IMIS/G/249667/258485/2026',
      'INSURED NAME: TBEA CO. LIMITED /',
    ])
  })

  it('keeps Cover sentence + In addition in one paragraph', () => {
    const reflowed = reflowTranslationDisplayLines(
      [
        'Loss of or damage to any motor car described in the schedule and its accessories whilst thereon.',
        'In addition, if such vehicle is disabled by reason of loss or damage, the Corporation will bear the cost.',
      ].join('\n'),
    )
    expect(reflowed).toContain('thereon. In addition, if such vehicle')
    expect(reflowed.includes('\n\n')).toBe(false)
  })

  it('repairs OCR 11) / |||) roman markers beside peers', () => {
    const lines = reflowTranslationDisplayLines(
      [
        '(i) by frost or freezing or by water in the carburettor',
        '11) puncture punctures or bursts to tyres',
        '|||) loss of use depreciation wear and tear',
      ].join('\n'),
    )
      .split('\n')
      .filter((line) => line.trim())
    expect(lines[1]).toMatch(/^ii\)/)
    expect(lines[2]).toMatch(/^iii\)/)
  })

  it('does not glue a bare top-level marker onto a nested marker line', () => {
    const lines = reflowTranslationDisplayLines(
      ['1.', '1.1 The Contractor shall perform the Works', '(a) design', 'i. testing'].join('\n'),
    )
      .split('\n')
      .filter((line) => line.trim())
    expect(lines[0]).toBe('1.')
    expect(lines).toContain('1.1 The Contractor shall perform the Works')
    expect(lines).toContain('(a) design')
    expect(lines).toContain('i. testing')
  })

  it('splits glued nested markers after sentence punctuation', () => {
    const lines = reflowTranslationDisplayLines(
      '1. Scope of Works. 1.1 The Contractor shall deliver; (a) design and engineering',
    )
      .split('\n')
      .filter((line) => line.trim())
    expect(lines).toEqual([
      '1. Scope of Works.',
      '1.1 The Contractor shall deliver;',
      '(a) design and engineering',
    ])
  })

  it('keeps marker-only nested lines separate and decimals intact', () => {
    const lines = reflowTranslationDisplayLines(['1.', '1.1', '(a)', 'ii.'].join('\n')).split('\n')
    expect(lines.filter((line) => line.trim())).toEqual(['1.', '1.1', '(a)', 'ii.'])
    const decimal = reflowTranslationDisplayLines(
      'The Contractor claims an additional amount of approximately 3.5 million shillings for the delay.',
    )
    expect(decimal).toContain('3.5 million shillings')
    expect(decimal).not.toMatch(/3\.\s*\n\s*5/)
  })
})

describe('withMarkdownHardLineBreaks', () => {
  it('keeps letter-head lines from collapsing into one paragraph', () => {
    expect(
      withMarkdownHardLineBreaks(
        ['TBEA', 'No. 23, Chang\'an Road', '8th Sept 2026', '', 'Dear Sir,'].join('\n'),
      ),
    ).toBe(['TBEA  ', "No. 23, Chang'an Road  ", '8th Sept 2026', '', 'Dear Sir,'].join('\n'))
  })

  it('leaves a single paragraph break, not stacked blank lines', () => {
    expect(withMarkdownHardLineBreaks('合同形式\n\n\n正文段落')).toBe('合同形式\n\n正文段落')
  })
})

describe('splitContrastParagraphs', () => {
  it('splits wrapped English letter paragraphs instead of keeping the whole page as one block', () => {
    const source = [
      'We refer to your Letter Ref. TBEA/TTGRUP/LOT1/2026076',
      'dated 8 September 2026 regarding your request for',
      'additional installation items and corresponding',
      'adjustment of the Contract Price for certain equipment at',
      'Same and Bukoba Substations.',
      'The Consultant has reviewed your submission and the',
      'contractual basis stated therein.',
      'Your submission identifies the following installation',
      'activities for which you state that no separate installation',
      'items are provided under Schedule No. 4:',
    ].join('\n')
    const parts = splitContrastParagraphs(source)
    expect(parts.length).toBeGreaterThanOrEqual(3)
    expect(parts[0]).toContain('We refer to your Letter')
    expect(parts[0]).toContain('Bukoba Substations.')
    expect(parts.some((part) => part.startsWith('The Consultant has reviewed'))).toBe(true)
    expect(parts.some((part) => part.startsWith('Your submission identifies'))).toBe(true)
  })

  it('keeps Chinese body sentences from being glued across a period + new paragraph', () => {
    const parts = splitContrastParagraphs(
      '我们参考了您于2026年9月8日发出的事由函件。\n顾问已审阅了您的提交材料以及其中所述的合同依据。',
    )
    expect(parts.length).toBeGreaterThanOrEqual(2)
    expect(parts[0]).toContain('事由函件')
    expect(parts.some((part) => part.startsWith('顾问已审阅'))).toBe(true)
  })
})

describe('withHtmlTextLineBreaks', () => {
  it('does not treat > inside quoted attributes as a text-node boundary', () => {
    const html = '<p title="a>b">Line one\nLine two</p>'
    const next = withHtmlTextLineBreaks(html)
    expect(next).toContain('title="a>b"')
    expect(next).toContain('Line one<br>Line two')
  })

  it('turns newlines inside a paragraph into <br>', () => {
    expect(withHtmlTextLineBreaks('<p>TBEA\nNo. 23\n8th Sept 2026</p>')).toBe(
      '<p>TBEA<br>No. 23<br>8th Sept 2026</p>',
    )
  })

  it('drops empty paragraphs, leading/trailing <br>, and stacked <br>', () => {
    expect(withHtmlTextLineBreaks('<p><br>A<br></p><p><br></p><p>B<br><br>C</p>')).toBe(
      '<p>A</p><p>B<br>C</p>',
    )
  })

  it('collapses OCR newlines inside table cells instead of stacking <br>', () => {
    const html =
      '<table><tr><th>Item</th><th>Entry</th></tr>' +
      '<tr><td>Name</td><td>Tembo\nNickel\nProject</td></tr></table>'
    const next = withHtmlTextLineBreaks(html)
    expect(next).toContain('<td>Tembo Nickel Project</td>')
    expect(next).not.toContain('<br>')
  })

  it('still hard-breaks letter-head prose outside tables', () => {
    const html =
      '<p>TBEA\nNo. 23</p><table><tr><td>A\nB</td></tr></table><p>8th Sept 2026\nDear Sir</p>'
    const next = withHtmlTextLineBreaks(html)
    expect(next).toContain('<p>TBEA<br>No. 23</p>')
    expect(next).toContain('<td>A B</td>')
    expect(next).toContain('<p>8th Sept 2026<br>Dear Sir</p>')
  })
})
