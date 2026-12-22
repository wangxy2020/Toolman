import { describe, expect, it, vi } from 'vitest'
import type { ChatMessage } from '@toolman/model-gateway'

vi.mock('../../db/repos', () => ({ getMessageRepository: vi.fn() }))
vi.mock('../blob.service', () => ({ getBlobDataUrl: vi.fn() }))

import { buildOmittedHistoryHint, selectRecentHistoryMessages } from './chat-messages'

function msg(role: 'user' | 'assistant', content: string): ChatMessage {
  return { role, content }
}

describe('selectRecentHistoryMessages', () => {
  it('keeps short history intact with zero omitted', () => {
    const history = [msg('user', 'hi'), msg('assistant', 'hello')]
    const result = selectRecentHistoryMessages(history)
    expect(result.kept).toEqual(history)
    expect(result.omittedCount).toBe(0)
  })

  it('caps history at maxMessages and keeps the newest turns in order', () => {
    const history: ChatMessage[] = []
    for (let i = 0; i < 24; i += 1) {
      history.push(msg(i % 2 === 0 ? 'user' : 'assistant', `turn-${i}`))
    }
    const result = selectRecentHistoryMessages(history, { maxMessages: 16, maxTokens: 6_000 })
    expect(result.kept).toHaveLength(16)
    expect(result.omittedCount).toBe(8)
    expect(result.kept[0]?.content).toBe('turn-8')
    expect(result.kept.at(-1)?.content).toBe('turn-23')
  })

  it('stops within token budget while always keeping at least minMessages', () => {
    const longText = 'a'.repeat(4_000) // ~1000 tokens
    const history = [
      msg('user', longText),
      msg('assistant', longText),
      msg('user', longText),
      msg('assistant', longText),
    ]
    const result = selectRecentHistoryMessages(history, { maxMessages: 16, maxTokens: 500, minMessages: 2 })
    expect(result.kept).toHaveLength(2)
    expect(result.omittedCount).toBe(2)
    expect(result.kept[0]).toBe(history[2])
    expect(result.kept[1]).toBe(history[3])
  })
})

describe('buildOmittedHistoryHint', () => {
  it('returns null when nothing was omitted', () => {
    expect(buildOmittedHistoryHint(0, true)).toBeNull()
  })

  it('mentions long-term memory when memory is enabled', () => {
    expect(buildOmittedHistoryHint(12, true)).toContain('长期记忆')
    expect(buildOmittedHistoryHint(12, false)).not.toContain('长期记忆')
  })
})
