import { describe, expect, it } from 'vitest'
import {
  parseClauseDocument,
  resolveDocumentClauseLayout,
  splitDefinitionItems,
  splitJammedClauseNumbers,
  splitJammedListMarkers,
} from './translation-display-clauses'
import { buildTranslationDisplayBlocks } from './translation-display-blocks'

describe('clause document layout', () => {
  it('normalizes 3-column clause grids whose numbers are glued to the wrong cell', () => {
    const doc = parseClauseDocument(
      [
        '| | |1.7.3 如果雇主确信本合同的所有先决条件都已满足，他应及时向承包商出具一份合同开始证明书|',
        '|---|---|---|',
        '|1.8|转让|1.8.1 任何一方不得转让本合同的全部或任何部分。但是，任何一方： （a）经另一方事先同意后，可以转让；以及（b）可作为银行的担保，|',
        '|1.9|文档的保管和提供 1.9.1|本合同中的规范书和图纸应由雇主保管。|',
        '| |1.9.2|除被雇主接管外，承包商的所有文档均由承包商保管和维护。|',
        '|1.10 延迟的图纸或指示 1.10.1|如果因未在合理期限内向承包商发出必要的图纸或指示，承包商应通知项目经理。|',
      ].join('\n'),
    )
    expect(doc?.rows.map((row) => [row.heading ?? '', row.number ?? ''])).toEqual([
      ['', '1.7.3'],
      ['1.8 转让', '1.8.1'],
      ['1.9 文档的保管和提供', '1.9.1'],
      ['', '1.9.2'],
      ['1.10 延迟的图纸或指示', '1.10.1'],
    ])
    expect(doc?.rows[1]?.body).toEqual([
      '任何一方不得转让本合同的全部或任何部分。但是，任何一方：',
      '（a）经另一方事先同意后，可以转让；以及',
      '（b）可作为银行的担保，',
    ])
  })

  it('reads 4-column and 2-column clause grids into the same rows', () => {
    const four = parseClauseDocument(
      [
        '|3.1|项目经理的职责和权限|3.1.1|雇主应任命项目经理来履行合同规定的职责。|',
        '|---|---|---|---|',
        '| | |3.1.2|项目经理无权修改合同。|',
      ].join('\n'),
    )
    expect(four?.rows[0]).toMatchObject({ heading: '3.1 项目经理的职责和权限', number: '3.1.1' })
    expect(four?.rows[1]).toMatchObject({ number: '3.1.2', body: ['项目经理无权修改合同。'] })

    const two = parseClauseDocument(
      [
        '| |承包商，并应采用SCC附件形式，或经雇主批准的其他形式|',
        '|---|---|',
        '|4.2.3|承包商应确保履约保函在承包商完工和纠正任何缺陷之前有效且可执行。|',
        '|4.2.4|雇主除根据合同有权获得的金额外，不得依据履约保函提出索赔。|',
      ].join('\n'),
    )
    expect(two?.rows.map((row) => row.number ?? '')).toEqual(['', '4.2.3', '4.2.4'])
  })

  it('lays out numbered prose pages with the same clause rows', () => {
    const doc = parseClauseDocument(
      [
        '1.4 法律和语言',
        '1.4.1 本合同受坦桑尼亚法律或SCC中规定的其他司法管辖区的法律管辖。',
        '1.4.2 本合同的适用语言为SCC中所述的语言。',
        '1.5 文档优先顺序',
        '1.5.1 就解释而言，文档的优先顺序应遵循以下顺序：',
        '（a）协议书， （b）接受函，',
        '（c）谈判纪要',
      ].join('\n'),
    )
    expect(doc?.rows.map((row) => [row.heading ?? '', row.number ?? ''])).toEqual([
      ['1.4 法律和语言', '1.4.1'],
      ['', '1.4.2'],
      ['1.5 文档优先顺序', '1.5.1'],
    ])
    expect(doc?.rows[2]?.body).toEqual([
      '就解释而言，文档的优先顺序应遵循以下顺序：',
      '（a）协议书，',
      '（b）接受函，',
      '（c）谈判纪要',
    ])
  })

  it('treats short numbered lines without children as clauses, not section titles', () => {
    const doc = parseClauseDocument(
      [
        '7.1 由罢工者或参与劳资纠纷的人员造成',
        '7.2 源于罢工、封锁、劳资纠纷、暴乱或民事骚乱',
        '8.1 本保险自货物离开仓库开始运输时生效，在正常运输过程中持续有效。',
      ].join('\n'),
    )
    expect(doc?.rows.map((row) => [row.heading ?? '', row.number ?? ''])).toEqual([
      ['', '7.1'],
      ['', '7.2'],
      ['', '8.1'],
    ])
  })

  it('keeps markdown section headings as full-width titles inside clause pages', () => {
    const doc = parseClauseDocument(
      [
        '5.1 在任何情况下，本保险不承保因被保险人知情的不适航所造成的损失。',
        '# 战争排除条款',
        '6.1 战争、内战、叛乱、暴动或由此产生的内乱。',
      ].join('\n'),
    )
    expect(doc?.rows.map((row) => row.title ?? row.number)).toEqual(['5.1', '战争排除条款', '6.1'])
  })

  it('leaves letters, schedules and data tables to the generic layout', () => {
    expect(
      parseClauseDocument(
        ['|Item|Limit|', '|---|---|', '|Strike, Riots|2,725,000,000|', '|Cross Liability|Included|'].join(
          '\n',
        ),
      ),
    ).toBeNull()
    expect(
      parseClauseDocument('我方提及上述项目以及合同的相关条款。根据 GCC 条款 10.1，工程应在 730 天内完成。'),
    ).toBeNull()
    expect(
      buildTranslationDisplayBlocks('1.1 Nested detail for access roads.').some(
        (block) => block.type === 'clauses',
      ),
    ).toBe(false)
  })

  it('splits list markers only for real sequences, not cross-references', () => {
    expect(splitJammedListMarkers('（e）合同特殊条款， （f）合同一般条款')).toEqual([
      '（e）合同特殊条款，',
      '（f）合同一般条款',
    ])
    expect(splitJammedListMarkers('应遵守第3.1款中的子条款(a)和(b)，并应常驻现场。')).toEqual([
      '应遵守第3.1款中的子条款(a)和(b)，并应常驻现场。',
    ])
  })

  it('splits sub-clause numbers jammed onto one line', () => {
    expect(splitJammedClauseNumbers('5.1.1 仅作为被保险标的物时生效；5.1.2 在以下情况下终止')).toEqual([
      '5.1.1 仅作为被保险标的物时生效；',
      '5.1.2 在以下情况下终止',
    ])
  })

  it('aligns continuation text and titled definition groups in the clause grid', () => {
    const page4 = parseClauseDocument(
      [
        '作品的；以及这些人的合法继承人。-DARBI 一到三名根据第20.2条指定的个人',
        '',
        '1.1.3 日期、测试、期限和完工 -基础日期是指招标最后提交日期的前28天。-开始日期是指根据第8.1条通知的日期。-日指日历日，年指365天',
      ].join('\n'),
      { allowSingleClause: true, allowContinuation: true },
    )
    expect(page4?.intro).toBe('')
    expect(page4?.rows).toEqual([
      { body: ['作品的；以及这些人的合法继承人。', 'DARBI 一到三名根据第20.2条指定的个人'] },
      {
        heading: '1.1.3 日期、测试、期限和完工',
        body: [
          '基础日期是指招标最后提交日期的前28天。',
          '开始日期是指根据第8.1条通知的日期。',
          '日指日历日，年指365天',
        ],
      },
    ])
    expect(splitDefinitionItems('应编制C-ESMP并提交。')).toEqual(['应编制C-ESMP并提交。'])
  })

  it('keeps single-clause and continuation pages in the same clause grid for a clause document', () => {
    const profile = resolveDocumentClauseLayout([
      { pageNumber: 1, text: '合同一般条款' },
      { pageNumber: 2, text: '1.1 定义\n1.1.1 合同是指合同协议。\n1.1.2 雇主是指合同中指名的人。' },
      { pageNumber: 7, text: '履约保证金是指第4.2条项下的安全。现场是指永久工程应执行的地点。' },
      { pageNumber: 16, text: '|3.1|项目经理|3.1.1|雇主应任命项目经理。|\n|---|---|---|---|\n| | |3.1.2|项目经理无权修改合同。|' },
      { pageNumber: 17, text: '3.1.5 除本条款另有规定外：（a）在履行职责时，（b）项目经理无权解免任何一方（d）项目经理为应对的任何行为' },
      { pageNumber: 18, text: '3.2 授权\n3.2.1 项目经理可委托代表。\n3.2.2 代表应常驻现场。' },
      { pageNumber: 125, text: '# 附录 A\n以下指标可根据合同的具体情况进行修改。' },
    ])
    expect(profile).toEqual({ headed: true, firstClausePage: 2, lastClausePage: 18 })

    const page17 = parseClauseDocument(
      '3.1.5 除本条款另有规定外：（a）在履行职责时，（b）项目经理无权解免任何一方（d）项目经理为应对的任何行为',
      { allowSingleClause: true, allowContinuation: true },
    )
    expect(page17?.rows).toEqual([
      {
        heading: undefined,
        number: '3.1.5',
        body: [
          '除本条款另有规定外：',
          '（a）在履行职责时，',
          '（b）项目经理无权解免任何一方',
          '（d）项目经理为应对的任何行为',
        ],
      },
    ])

    const page7 = parseClauseDocument(
      '履约保证金是指第4.2条项下的安全。现场是指永久工程应执行的地点。\n性剥削和虐待（SEA）指以下内容：',
      { allowSingleClause: true, allowContinuation: true },
    )
    expect(page7?.rows).toEqual([
      {
        body: [
          '履约保证金是指第4.2条项下的安全。现场是指永久工程应执行的地点。',
          '性剥削和虐待（SEA）指以下内容：',
        ],
      },
    ])
  })
})
