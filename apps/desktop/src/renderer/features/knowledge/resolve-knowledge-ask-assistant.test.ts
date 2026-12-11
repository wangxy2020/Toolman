import { describe, expect, it } from 'vitest'
import type { Assistant } from '@toolman/shared'
import {
  isKnowledgeAskAssistant,
  resolveKnowledgeAskAssistant,
} from './resolve-knowledge-ask-assistant'

function assistant(partial: Partial<Assistant> & Pick<Assistant, 'id' | 'name'>): Assistant {
  return {
    workspaceId: 'ws',
    modelId: 'ollama:gemma4:latest',
    description: '',
    systemPrompt: '',
    temperature: 0.7,
    contextLength: 0,
    maxTokens: 0,
    enableMaxTokens: false,
    topP: 1,
    parameters: {},
    isPinned: false,
    createdAt: 1,
    updatedAt: 1,
    ...partial,
  } as Assistant
}

describe('resolveKnowledgeAskAssistant', () => {
  const general = assistant({ id: 'a-general', name: '通用智能体', isPinned: true })
  const automation = assistant({ id: 'a-auto', name: '自动化', isPinned: true })
  const project = assistant({ id: 'a-pm', name: '项目管理', isPinned: true })
  const classroom = assistant({ id: 'a-class', name: '课堂', isPinned: true })
  const custom = assistant({ id: 'a-custom', name: '我的助手' })

  it('excludes module agents from ask candidates', () => {
    expect(isKnowledgeAskAssistant(automation)).toBe(false)
    expect(isKnowledgeAskAssistant(project)).toBe(false)
    expect(isKnowledgeAskAssistant(classroom)).toBe(false)
    expect(isKnowledgeAskAssistant(general)).toBe(true)
    expect(isKnowledgeAskAssistant(custom)).toBe(true)
  })

  it('keeps the current active agent-page assistant', () => {
    expect(resolveKnowledgeAskAssistant([general, custom], custom.id)?.id).toBe('a-custom')
  })

  it('falls back to 通用智能体 when current is a module agent', () => {
    expect(
      resolveKnowledgeAskAssistant([automation, project, classroom, general, custom], automation.id)
        ?.id,
    ).toBe('a-general')
  })

  it('falls back to first askable when 通用智能体 is missing', () => {
    expect(resolveKnowledgeAskAssistant([automation, custom], automation.id)?.id).toBe('a-custom')
  })

  it('returns null when only excluded assistants exist', () => {
    expect(resolveKnowledgeAskAssistant([automation, project], automation.id)).toBeNull()
  })
})
