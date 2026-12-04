import { describe, expect, it } from 'vitest'
import {
  buildChatWithTranslationDraft,
  buildTranslationAgentHiddenContext,
  isTranslationAgentContextText,
  TRANSLATION_AGENT_CONTEXT_MAX_CHARS,
} from './translation-ask-agent-draft'

describe('buildChatWithTranslationDraft', () => {
  it('defaults to whole-document scope even when a page is available', () => {
    const draft = buildChatWithTranslationDraft({
      title: '合同.pdf',
      sourceText: 'full source',
      targetText: 'full target',
      pageNumber: 2,
      pageSourceText: 'page source',
      pageTargetText: 'page target',
    })
    expect(draft).toContain('「合同.pdf」')
    expect(draft).toContain('（全文）')
    expect(draft).not.toContain('第 2 页')
    expect(draft).not.toContain('page source')
    expect(draft).toContain('我的问题：')
  })

  it('falls back to current page only when full texts are empty', () => {
    const draft = buildChatWithTranslationDraft({
      title: '合同.pdf',
      sourceText: '',
      targetText: '',
      pageNumber: 3,
      pageSourceText: 'only page',
      pageTargetText: '',
    })
    expect(draft).toContain('（第 3 页）')
    expect(draft).not.toContain('（全文）')
  })

  it('mentions missing content when empty', () => {
    const draft = buildChatWithTranslationDraft({
      title: '',
      sourceText: '',
      targetText: '',
    })
    expect(draft).toContain('翻译文档')
    expect(draft).toContain('暂无解析或翻译文本')
  })
})

describe('buildTranslationAgentHiddenContext', () => {
  it('prefers full document texts over page snapshots', () => {
    const context = buildTranslationAgentHiddenContext({
      title: '合同.pdf',
      sourceText: 'full source',
      targetText: '全文译文',
      pageNumber: 2,
      pageSourceText: 'page source',
      pageTargetText: 'page target',
    })
    expect(context).toBeTruthy()
    expect(isTranslationAgentContextText(context!)).toBe(true)
    expect(context).toContain('范围：全文')
    expect(context).toContain('## 原文\n\nfull source')
    expect(context).toContain('## 译文\n\n全文译文')
    expect(context).not.toContain('page source')
  })

  it('returns null when there is no parse/translate text', () => {
    expect(
      buildTranslationAgentHiddenContext({
        title: 'a.pdf',
        sourceText: '',
        targetText: '',
      }),
    ).toBeNull()
  })

  it('truncates oversized context', () => {
    const huge = '字'.repeat(TRANSLATION_AGENT_CONTEXT_MAX_CHARS + 100)
    const context = buildTranslationAgentHiddenContext({
      title: 'big.pdf',
      sourceText: huge,
      targetText: '',
    })
    expect(context!.length).toBeLessThan(huge.length + 500)
    expect(context).toContain('已截断')
  })
})
