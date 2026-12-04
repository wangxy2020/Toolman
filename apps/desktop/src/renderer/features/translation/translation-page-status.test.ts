import { describe, expect, it, vi } from 'vitest'
import { buildTranslationPageStatusFallback } from './translation-page-status'

const t = (key: string, vars?: Record<string, string>) => {
  if (key === 'translationPage.documents.translateProgress') {
    return `翻译中 ${vars?.percent}%（${vars?.completed}/${vars?.total} 页）`
  }
  if (key === 'translationPage.documents.parseProgress') {
    return `解析中 ${vars?.percent}%（${vars?.completed}/${vars?.total} 页）`
  }
  if (key === 'translationPage.documents.pageTranslating') return '正在翻译本页…'
  return key
}

describe('buildTranslationPageStatusFallback', () => {
  it('shows translate page progress while document translation is running', () => {
    const status = buildTranslationPageStatusFallback({
      t,
      error: null,
      setError: vi.fn(),
      documentError: null,
      setDocumentError: vi.fn(),
      saveHint: null,
      isDocuments: true,
      documentParsing: false,
      documentParseProgress: null,
      documentTranslateProgress: { completed: 2, total: 8, percent: 25 },
      documentBusy: true,
      translating: true,
      modelId: 'm',
      providers: [],
    })
    expect(status?.text).toBe('翻译中 25%（2/8 页）')
  })
})
