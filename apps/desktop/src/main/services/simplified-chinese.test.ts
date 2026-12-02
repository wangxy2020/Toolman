import { describe, expect, it } from 'vitest'
import { buildTranslatePrompt } from './agent-llm'
import { toSimplifiedChinese } from './simplified-chinese'

describe('toSimplifiedChinese', () => {
  it('converts Taiwan traditional wording to mainland simplified', () => {
    expect(toSimplifiedChinese('軟體與網路保險條款，這是一個專案')).toBe(
      '软件与网络保险条款，这是一个项目',
    )
  })

  it('leaves English and already-simplified text alone', () => {
    expect(toSimplifiedChinese('Claim Preparation Cost')).toBe('Claim Preparation Cost')
    expect(toSimplifiedChinese('索赔准备费用')).toBe('索赔准备费用')
  })
})

describe('buildTranslatePrompt', () => {
  it('requires simplified Chinese when target is zh', () => {
    const prompt = buildTranslatePrompt('|Item|Limit|', 'Simplified Chinese (简体中文)', 'zh')
    expect(prompt).toContain('Simplified Chinese')
    expect(prompt).toContain('Traditional Chinese')
    expect(prompt).toContain('简体中文')
  })
})
