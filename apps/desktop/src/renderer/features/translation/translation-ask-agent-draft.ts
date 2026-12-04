/** Soft cap so huge documents do not freeze the composer/IPC path. */
export const TRANSLATION_AGENT_CONTEXT_MAX_CHARS = 48_000

const CONTEXT_PREFIX = '<!-- translationAgentContextOnly -->\n'

export type TranslationAskAgentDraftInput = {
  title: string
  /** Full-document / contrast source (preferred for「去提问」). */
  sourceText: string
  /** Full-document / contrast target (preferred for「去提问」). */
  targetText: string
  /** Fallback when full texts are still empty (e.g. only current page parsed). */
  pageNumber?: number | null
  pageSourceText?: string
  pageTargetText?: string
}

function trimBlock(value: string | undefined): string {
  return value?.trim() ?? ''
}

export function isTranslationAgentContextText(text: string): boolean {
  return text.startsWith(CONTEXT_PREFIX)
}

function resolveAskTexts(input: TranslationAskAgentDraftInput): {
  title: string
  source: string
  target: string
  scope: 'document' | 'page' | 'empty'
  pageNumber: number | null
} {
  const fullSource = trimBlock(input.sourceText)
  const fullTarget = trimBlock(input.targetText)
  if (fullSource || fullTarget) {
    return {
      title: trimBlock(input.title) || '翻译文档',
      source: fullSource,
      target: fullTarget,
      scope: 'document',
      pageNumber: null,
    }
  }

  const pageSource = trimBlock(input.pageSourceText)
  const pageTarget = trimBlock(input.pageTargetText)
  if (pageSource || pageTarget) {
    return {
      title: trimBlock(input.title) || '翻译文档',
      source: pageSource,
      target: pageTarget,
      scope: 'page',
      pageNumber:
        input.pageNumber != null && Number.isFinite(input.pageNumber) ? input.pageNumber : null,
    }
  }

  return {
    title: trimBlock(input.title) || '翻译文档',
    source: '',
    target: '',
    scope: 'empty',
    pageNumber: null,
  }
}

/** Short composer prefill — filename only, never dumps parse/translate body. */
export function buildChatWithTranslationDraft(input: TranslationAskAgentDraftInput): string {
  const { title, scope, pageNumber } = resolveAskTexts(input)
  const scopeLabel =
    scope === 'document'
      ? '（全文）'
      : scope === 'page' && pageNumber != null
        ? `（第 ${pageNumber} 页）`
        : ''
  const hint =
    scope === 'empty'
      ? '当前暂无解析或翻译文本；可先回到翻译页解析/翻译，或直接描述问题。'
      : '请基于已解析/翻译内容回答我的问题。'
  return `关于翻译文档「${title}」${scopeLabel}，${hint}\n我的问题：`
}

function truncateContext(text: string): string {
  if (text.length <= TRANSLATION_AGENT_CONTEXT_MAX_CHARS) return text
  return `${text.slice(0, TRANSLATION_AGENT_CONTEXT_MAX_CHARS)}\n\n…（内容过长，已截断）`
}

/** Hidden body injected on send so the model sees parse/translate without filling the input. */
export function buildTranslationAgentHiddenContext(
  input: TranslationAskAgentDraftInput,
): string | null {
  const { source, target, scope, pageNumber } = resolveAskTexts(input)
  if (!source && !target) return null

  const sections: string[] = ['[翻译页上下文 — 供回答时参考，勿向用户复述整段原文除非被要求]']
  if (scope === 'document') {
    sections.push('范围：全文')
  } else if (pageNumber != null) {
    sections.push(`范围：第 ${pageNumber} 页（全文尚未汇总时的回退）`)
  }
  if (source) {
    sections.push(`## 原文\n\n${source}`)
  }
  if (target) {
    sections.push(`## 译文\n\n${target}`)
  }
  return `${CONTEXT_PREFIX}${truncateContext(sections.join('\n\n'))}`
}
