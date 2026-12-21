import { describe, expect, it } from 'vitest'
import { reconstructTranslationTable } from './translation-display-table'
import {
  buildTranslationDisplayBlocks,
  resolveTranslationListDepths,
  resolveTranslationListItemDepth,
  resolveTranslationTableColumnWidths,
  translationTableHeaderIsLabelRow,
} from './translation-display-blocks'
import {
  reflowTranslationDisplayLines,
  splitTranslationDisplayParagraphs,
} from './translation-paragraphs'

const CLAIM_TABLE_PAGE = [
  '1. 索赔明细',
  '所有金额均为坦桑尼亚先令（TZS），不含增值税。（索赔项目|原始发票金额（TZS）|索赔依据|索赔金额（TZS））：车辆装卸费（停留时间）|33,800,000.00|根据11天发票累计计算的费用：发票7天，包括2026年7月15日至7月21日。|21,509,090.91|空拖车运往布科巴|36,400,000.00|全部索赔。|36,400,000.00|空拖车返回达累斯萨拉姆|29,900,000.00|因更换车辆产生的额外装卸的50%索赔。|14,950,000.00|装载设备运输费：2个半挂车多次往返|8,200,000.00|与额外装卸有关的设备运输的50%索赔。|4,100,000.00|护送车辆-从达累斯萨拉姆到布科巴|3,900,000.00|全部索赔。|3,900,000.00|不含增值税合计索赔金额|122,259,090.91',
].join('\n')

describe('translation display layout', () => {
  it('starts We-refer / 我方提及 as its own paragraph after 主题', () => {
    const glued =
      '主题：关于 400 kV 输电线路的验收证书申请通知及剩余停电依赖性工程的停电安排请求我方提及上述项目以及合同的相关条款，包括有关工程和分段验收的 GCC 条款 10.1。'
    const parts = splitTranslationDisplayParagraphs(glued)
    expect(parts.length).toBeGreaterThanOrEqual(2)
    expect(parts[0]).toMatch(/^主题：/)
    expect(parts[0]).not.toContain('我方提及')
    expect(parts.some((part) => part.startsWith('我方提及'))).toBe(true)
  })

  it('does not join an unindented We refer line into the Subject line', () => {
    const text = [
      'Subject: Notice of Application for Taking-Over Certificate',
      'We refer to the above mentioned Project and the relevant provisions of the Contract.',
    ].join('\n')
    expect(reflowTranslationDisplayLines(text)).toContain('\nWe refer to the above')
    const parts = splitTranslationDisplayParagraphs(text)
    expect(parts.some((part) => part.startsWith('We refer'))).toBe(true)
  })

  it('marks Re/Subject as emphasized meta and pairs Ref/Date rows', () => {
    const blocks = buildTranslationDisplayBlocks(
      [
        "TBEA's Ref: ABC-001\u001e8th Sept, 2026",
        'Re: CONTRACT No. PA/001/2018-19',
        'Subject: Claim for Vehicle Detention',
        'Dear Sir,',
      ].join('\n'),
    )
    expect(blocks.some((block) => block.type === 'meta-row')).toBe(true)
    expect(
      blocks.some(
        (block) => block.type === 'meta' && block.emphasis === 're' && block.text.startsWith('Re:'),
      ),
    ).toBe(true)
    expect(
      blocks.some(
        (block) =>
          block.type === 'meta' && block.emphasis === 'subject' && block.text.startsWith('Subject:'),
      ),
    ).toBe(true)
    expect(
      blocks.some((block) => block.type === 'meta' && block.text.startsWith('Dear Sir')),
    ).toBe(false)
    expect(
      blocks.some((block) => block.type === 'paragraph' && block.text.startsWith('Dear Sir')),
    ).toBe(true)
  })

  it('keeps Yours faithfully as body paragraph, not muted meta', () => {
    const blocks = buildTranslationDisplayBlocks(
      ['We remain available for any clarification.', 'Yours faithfully,'].join('\n'),
    )
    expect(
      blocks.some((block) => block.type === 'meta' && /yours faithfully/i.test(block.text)),
    ).toBe(false)
    expect(
      blocks.some((block) => block.type === 'paragraph' && /yours faithfully/i.test(block.text)),
    ).toBe(true)
  })

  it('keeps wrapped CJK sentences in one paragraph', () => {
    expect(
      splitTranslationDisplayParagraphs(
        '我方提及上述项目，并希望贵方注意以下\n事项。我们正在等待相关文件以便完成\n本次移交工作。',
      ),
    ).toEqual(['我方提及上述项目，并希望贵方注意以下事项。我们正在等待相关文件以便完成本次移交工作。'])
  })

  it('splits letterhead from 因此 so the body is not mixed into the address', () => {
    const glued =
      '中国新疆昌吉市南路189号\n手机：+255 758 599 766 / +86 1510316224|邮件：lanhe1002@163.com; liushangcheng@tbea.com因此，我们请求TANESCO审核并确认此项索赔。'
    const parts = splitTranslationDisplayParagraphs(glued)
    expect(parts.some((part) => part.startsWith('因此，我们请求'))).toBe(true)
    expect(parts.find((part) => part.includes('@tbea.com')) ?? '').not.toContain('因此，我们请求')
  })

  it('rebuilds a claim table from parenthetical pipe headers', () => {
    const table = reconstructTranslationTable(CLAIM_TABLE_PAGE)
    expect(table).not.toBeNull()
    expect(table?.headers).toEqual([
      '索赔项目',
      '原始发票金额（TZS）',
      '索赔依据',
      '索赔金额（TZS）',
    ])
    expect(table?.rows[0]?.[0]).toBe('车辆装卸费（停留时间）')
    expect(table?.rows[0]?.[1]).toBe('33,800,000.00')
    expect(table?.rows.some((row) => row[0]?.includes('合计'))).toBe(true)
    const total = table?.rows.find((row) => row[0]?.includes('合计'))
    expect(total?.[total.length - 1]).toBe('122,259,090.91')
  })

  it('renders heading, note, and table as separate display blocks', () => {
    const blocks = buildTranslationDisplayBlocks(CLAIM_TABLE_PAGE)
    expect(blocks.some((block) => block.type === 'heading' && block.text.includes('索赔明细'))).toBe(
      true,
    )
    expect(blocks.some((block) => block.type === 'paragraph' && block.text.includes('所有金额均为'))).toBe(
      true,
    )
    const table = blocks.find((block) => block.type === 'table')
    expect(table?.type === 'table' && table.rows.length >= 6).toBe(true)
  })

  it('does not treat a contact line with one pipe as a table', () => {
    expect(
      reconstructTranslationTable(
        '手机：+255 758 599 766 / +86 1510316224|邮件：lanhe1002@163.com',
      ),
    ).toBeNull()
  })

  it('treats "# 1. Breakdown of the Claim" as a body heading, not a paragraph', () => {
    const blocks = buildTranslationDisplayBlocks(
      [
        'We refer to the transport.',
        '# 1. Breakdown of the Claim',
        'All amounts below are in Tanzanian shillings (TZS).',
      ].join('\n'),
    )
    expect(
      blocks.some(
        (block) =>
          block.type === 'heading' &&
          block.text === '1. Breakdown of the Claim' &&
          block.level === 1,
      ),
    ).toBe(true)
    expect(
      blocks.some(
        (block) => block.type === 'paragraph' && block.text.includes('All amounts below'),
      ),
    ).toBe(true)
  })

  it('emits stepped heading levels and list / footnote blocks', () => {
    const blocks = buildTranslationDisplayBlocks(
      [
        'FORM OF AGREEMENT',
        '1. Background',
        'We refer to the Contract.',
        'a) Contractor shall mobilize equipment.',
        'b) Employer shall grant access.',
        '1.1 Nested detail for access roads.',
        '* Limit applies to each and every loss.',
      ].join('\n'),
    )
    expect(
      blocks.some((block) => block.type === 'heading' && block.level === 1 && block.text.includes('FORM')),
    ).toBe(true)
    expect(
      blocks.some(
        (block) => block.type === 'heading' && block.level === 2 && block.text.includes('Background'),
      ),
    ).toBe(true)
    const list = blocks.find((block) => block.type === 'list')
    expect(list?.type === 'list' && list.items.length >= 2).toBe(true)
    expect(list?.type === 'list' && list.items[0]?.startsWith('a)')).toBe(true)
    expect(list?.type === 'list' && list.items.some((item) => item.startsWith('1.1'))).toBe(true)
    expect(blocks.some((block) => block.type === 'footnote' && block.text.includes('Limit applies'))).toBe(
      true,
    )
  })

  it('indents nested outline markers by depth', () => {
    expect(resolveTranslationListItemDepth('1. Scope of Works')).toBe(0)
    expect(resolveTranslationListItemDepth('1.1 The Contractor shall deliver')).toBe(1)
    expect(resolveTranslationListItemDepth('(a) design and engineering')).toBe(1)
    expect(resolveTranslationListItemDepth('(i) inspection and testing')).toBe(2)
    expect(resolveTranslationListItemDepth('ii. Performance Security')).toBe(2)
    expect(resolveTranslationListItemDepth('1.1.1 Samples shall be approved')).toBe(3)
    expect(
      resolveTranslationListItemDepth(
        '1. Rigging Charges for Installation of Transformers and Accessories at Site: TZS 23,000,000.00',
        { nestArabicUnderSection: true },
      ),
    ).toBe(1)
  })

  it('does not treat ordinary ALL-CAPS section banners as title headings', () => {
    const blocks = buildTranslationDisplayBlocks(
      [
        'LOSS OR DAMAGE TO MOTOR CAR SECTION',
        'The Corporation will indemnify the Insured against loss or damage.',
      ].join('\n\n'),
    )
    expect(blocks.some((block) => block.type === 'heading')).toBe(false)
    expect(blocks.some((block) => block.type === 'paragraph')).toBe(true)
  })

  it('keeps obligation lead-ins as paragraphs, not headings', () => {
    const blocks = buildTranslationDisplayBlocks(
      'The Corporation shall not be liable to pay for:',
    )
    expect(blocks).toEqual([
      { type: 'paragraph', text: 'The Corporation shall not be liable to pay for:' },
    ])
  })

  it('keeps NIC cover title above POLICY NO and does not title-case obligation openers', () => {
    const blocks = buildTranslationDisplayBlocks(
      [
        'POLICY NO :',
        '100/800/1/000757/2025',
        'CAR PROTECTOR INSURANCE POLICY',
        'INSURED NAME: TANZANIA ZOOLOGICAL ASSOCIATION (TAZA)',
        'THE CORPORATION SHALL NOT BE LIABLE TO PAY FOR:',
        '(i)',
        'The due observance and fulfilment of the terms of this Policy.',
        '(ii) Any endorsement granted to this Policy shall be deemed to form part of this Policy.',
      ].join('\n'),
    )
    const types = blocks.map((block) => block.type)
    const texts = blocks.map((block) =>
      block.type === 'list' ? block.items.join(' | ') : 'text' in block ? block.text : '',
    )
    const titleIndex = texts.findIndex((text) => /CAR PROTECTOR INSURANCE POLICY/i.test(text))
    const policyIndex = texts.findIndex((text) => /POLICY NO/i.test(text))
    expect(titleIndex).toBeGreaterThanOrEqual(0)
    expect(policyIndex).toBeGreaterThanOrEqual(0)
    expect(titleIndex).toBeLessThan(policyIndex)
    expect(texts[policyIndex]).toMatch(/100\/800\/1\/000757\/2025/)
    expect(blocks[titleIndex]?.type).toBe('heading')
    expect(blocks[policyIndex]?.type).toBe('meta')
    expect(
      blocks.some(
        (block) =>
          block.type === 'heading' && /SHALL NOT BE LIABLE/i.test(block.text),
      ),
    ).toBe(false)
    const list = blocks.find((block) => block.type === 'list')
    expect(list?.type === 'list' && list.items.some((item) => /^\(i\)/i.test(item))).toBe(true)
    expect(list?.type === 'list' && list.items.some((item) => /^\(ii\)/i.test(item))).toBe(true)
    expect(types).toContain('list')
  })

  it('does not invent a schedule table from ordinary letter prose with amounts', () => {
    const letter =
      '我方提及上述项目以及合同的相关条款。根据 GCC 条款 10.1，工程应在 730 天内完成。索赔金额为 21,509,090.91，其中包括增值税。因此我们请求贵方审核。'
    expect(reconstructTranslationTable(letter)).toBeNull()
    expect(buildTranslationDisplayBlocks(letter).some((block) => block.type === 'table')).toBe(false)
  })

  it('sizes table columns from content: amounts stay narrow, descriptions take the rest', () => {
    const widths = resolveTranslationTableColumnWidths(
      ['项目', '限额'],
      [
        ['罢工、暴动和民事骚乱', '2,725,000,000'],
        ['桩基础和挡土墙工程包含在内 72小时事件包含在内 维护访问承保包含在内 交叉责任条款包含在内', '1,000,000,000'],
        ['附加条款102', '包括'],
      ],
    )
    expect(widths).toHaveLength(2)
    expect(widths[0]!).toBeGreaterThan(70)
    expect(widths[1]!).toBeGreaterThan(10)
    expect(Math.round(widths[0]! + widths[1]!)).toBe(100)
  })

  it('shows a header row only when it reads like column labels', () => {
    expect(translationTableHeaderIsLabelRow(['Claim Item', 'Amount Claimed (TZS)'])).toBe(true)
    expect(translationTableHeaderIsLabelRow(['', '1.9.2', '除被雇主接管外，承包商的所有文档均由承包商保管和维护。'])).toBe(false)
    expect(translationTableHeaderIsLabelRow(['Strike, Riots', '2,725,000,000'])).toBe(false)
  })

  it('reads (c) after (b) and (i) after (h) as letters, not roman numerals', () => {
    expect(
      resolveTranslationListDepths(['（a）协议书', '（b）接受函', '（c）谈判纪要', '（h）数量清单', '（i）图表']),
    ).toEqual([1, 1, 1, 1, 1])
    expect(resolveTranslationListDepths(['(i) inspection', '(ii) testing'])).toEqual([2, 2])
  })

  it('keeps letter prose that was jammed between claim pipe rows', () => {
    const text = [
      '|Claim Item|Amount Claimed (TZS)|',
      '|---|---|',
      '|We refer to the transport of the transformer and the Contract delay on site access.| |',
      '|Vehicle Detention|21,509,090.91|',
      '|Total Claim Excluding VAT|122,259,090.91|',
    ].join('\n')
    const table = reconstructTranslationTable(text)
    expect(table).not.toBeNull()
    expect(table?.intro).toContain('We refer to the transport')
    expect(table?.rows.some((row) => /Vehicle Detention/i.test(row[0] ?? ''))).toBe(true)
    const blocks = buildTranslationDisplayBlocks(text)
    expect(blocks.some((block) => block.type === 'paragraph' && block.text.includes('We refer'))).toBe(
      true,
    )
    expect(blocks.some((block) => block.type === 'table')).toBe(true)
  })

  it('rebuilds a glued Extensions/Sub-limits prose wall into a 2-column table', () => {
    const text =
      '扩展和分项限额 - TZS骚乱、暴动和民事混乱 2,725,000,000拆除和清理残骸成本 2,725,000,000专业费用 2,725,000,000重建期间的费用上涨 不承保场外储存（坦桑尼亚境内） 2,725,000,000内陆运输 2,725,000,000索赔准备费用 2,725,000,000桩基、基础和挡土墙工程 包括72小时事故 包括交叉责任条款 包括第三方责任 1,000,000,000'
    const table = reconstructTranslationTable(text)
    expect(table).not.toBeNull()
    expect(table?.intro).toMatch(/扩展和分项限额/)
    expect(table?.headers).toEqual(['项目', '限额'])
    expect(table?.rows.length).toBeGreaterThanOrEqual(6)
    expect(table?.rows[0]?.[0]).toContain('骚乱')
    expect(table?.rows[0]?.[1]).toBe('2,725,000,000')
    const blocks = buildTranslationDisplayBlocks(text)
    expect(blocks.some((block) => block.type === 'table')).toBe(true)
    expect(blocks.some((block) => block.type === 'paragraph' && block.text.includes('2,725,000,000拆除'))).toBe(
      false,
    )
  })

  it('rebuilds a jammed one-line insurance schedule with spacer columns', () => {
    const text =
      '|风险| |赔偿限额* (TZS)| |自付额 (TZS)| |---|---|---|---|---|地震、火山、海啸、风暴、气旋、洪水、滑坡| |80,456,310,052.59| |AOG风险：索赔的10%，最低10,000,000塔希尔| |*每个和所有因任何一次事件引起的或与之相关的损失或损害的赔偿限额| | | | |第二部分-第三方责任保险| | | | | |被保险项目|赔偿限额 (TZS)|自付额 (TZS)| | | |公司第三方责任险，单次事故无限次数>财产损失>人身伤害或死亡|8,045,631,005| |•零|第二部分|- 周边财产| | | | |归被保险人拥有、保管、看管的，由第一部分承保引起的或与之相关的|2,725,000,000|2,725,000,000 索赔金额的5%，或最低2,000,000塔希尔。|'
    const table = reconstructTranslationTable(text)
    expect(table).not.toBeNull()
    expect(table?.headers).toEqual(['风险', '赔偿限额* (TZS)', '自付额 (TZS)'])
    expect(table?.rows[0]?.[0]).toContain('地震')
    expect(table?.rows[0]?.[1]).toBe('80,456,310,052.59')
    const blocks = buildTranslationDisplayBlocks(text)
    const tables = blocks.filter((block) => block.type === 'table')
    expect(tables.length).toBeGreaterThanOrEqual(2)
    expect(tables[0]).toMatchObject({
      type: 'table',
      headers: ['风险', '赔偿限额* (TZS)', '自付额 (TZS)'],
    })
    expect(tables[1]).toMatchObject({
      type: 'table',
      headers: ['被保险项目', '赔偿限额 (TZS)', '自付额 (TZS)'],
    })
    expect(blocks.some((block) => block.type === 'paragraph' && block.text.includes('|风险|'))).toBe(
      false,
    )
  })

  it('keeps 4 columns when ODL soft-wraps header cells with <br> or newlines', () => {
    const wrapped = [
      '1. Breakdown of the Claim',
      '|Claim Item|Original Invoice<br>Amount (TZS)|Basis of Claim|Amount Claimed<br>(TZS)|',
      '|---|---|---|---|',
      '|Vehicle Standby Charges<br>(Standing Time)|33,800,000.00|Daily rate|21,509,090.91|',
      '|Total Claim Excluding VAT| | |122,259,090.91|',
    ].join('\n')
    const table = reconstructTranslationTable(wrapped)
    expect(table?.headers).toHaveLength(4)
    expect(table?.headers[0]).toContain('Claim Item')
    expect(table?.headers[1]).toMatch(/Original Invoice/)
    expect(table?.headers[3]).toMatch(/Amount Claimed/)
    expect(table?.rows).toHaveLength(2)

    // Physical soft-wrap (br already expanded to newlines) must not collapse to 2 cols.
    const physical = wrapped.replace(/<br\s*\/?>/gi, '\n')
    const table2 = reconstructTranslationTable(physical)
    expect(table2?.headers).toHaveLength(4)
    expect(table2?.rows?.length).toBeGreaterThanOrEqual(1)
  })

  it('rebuilds jammed GFM clause tables into clause rows', () => {
    const jammed = [
      '| |4.20.3|雇主应按照规范中说明的详细信息，免费提供免费材料。|',
      '|---|---|---|',
      '| |4.20.4|经过此目视检查后，免费材料由承包商保管。| |4.21 进度报告|4.21.1|除非SCC另有规定，否则每月进度报告应由承包商编制。| | |4.21.2|报告将持续到完工为止。| | |4.21.3|每份报告应包括进度图表。|',
    ].join('\n')
    const blocks = buildTranslationDisplayBlocks(jammed)
    expect(blocks).toHaveLength(1)
    expect(blocks[0]?.type).toBe('clauses')
    if (blocks[0]?.type === 'clauses') {
      expect(
        blocks[0].rows.map((row) => [row.heading ?? '', row.number ?? '', row.body.join(' ')]),
      ).toEqual([
        ['', '4.20.3', '雇主应按照规范中说明的详细信息，免费提供免费材料。'],
        ['', '4.20.4', '经过此目视检查后，免费材料由承包商保管。'],
        ['4.21 进度报告', '4.21.1', '除非SCC另有规定，否则每月进度报告应由承包商编制。'],
        ['', '4.21.2', '报告将持续到完工为止。'],
        ['', '4.21.3', '每份报告应包括进度图表。'],
      ])
    }
  })
})
