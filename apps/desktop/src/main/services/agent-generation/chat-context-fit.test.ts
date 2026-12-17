import { describe, expect, it } from 'vitest'
import type { ChatMessage } from '@toolman/model-gateway'

import {
  compactChatMessagesForLongToolLoop,
  sanitizeChatMessagesForToolPairing,
} from './chat-context-fit'

function assistantWithTools(...ids: string[]): ChatMessage {
  return {
    role: 'assistant',
    content: '',
    tool_calls: ids.map((id) => ({ id, name: 'create_wall', arguments: '{}' })),
  }
}

function toolResult(id: string, content = 'ok'): ChatMessage {
  return { role: 'tool', tool_call_id: id, content }
}

function screenshotUser(): ChatMessage {
  return {
    role: 'user',
    content: [
      { type: 'text', text: '[computer_screenshot 桌面观察图像]' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,abc' } },
    ],
  }
}

describe('sanitizeChatMessagesForToolPairing', () => {
  it('drops orphan tool messages', () => {
    const messages: ChatMessage[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'hi' },
      toolResult('orphan'),
      { role: 'assistant', content: 'done' },
    ]

    expect(sanitizeChatMessagesForToolPairing(messages)).toEqual([
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'done' },
    ])
  })

  it('moves interleaved screenshots after the full tool batch', () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: 'draw' },
      assistantWithTools('a', 'b'),
      toolResult('a', 'wall-1'),
      screenshotUser(),
      toolResult('b', 'wall-2'),
    ]

    const sanitized = sanitizeChatMessagesForToolPairing(messages)
    expect(sanitized.map((m) => m.role)).toEqual([
      'user',
      'assistant',
      'tool',
      'tool',
      'user',
    ])
    expect(sanitized[2]).toMatchObject({ role: 'tool', tool_call_id: 'a' })
    expect(sanitized[3]).toMatchObject({ role: 'tool', tool_call_id: 'b' })
    expect(sanitized[4]?.role).toBe('user')
  })

  it('keeps a valid assistant→tools sequence intact', () => {
    const messages: ChatMessage[] = [
      assistantWithTools('a'),
      toolResult('a'),
      { role: 'user', content: 'next' },
    ]
    expect(sanitizeChatMessagesForToolPairing(messages)).toEqual(messages)
  })
})

describe('compactChatMessagesForLongToolLoop', () => {
  it('does not start a trim mid tool-batch', () => {
    const messages: ChatMessage[] = [{ role: 'system', content: 'sys' }]
    for (let i = 0; i < 16; i += 1) {
      const id = `call_${i}`
      messages.push(assistantWithTools(id), toolResult(id, `result-${i}`))
    }

    const compacted = compactChatMessagesForLongToolLoop(messages, 8)
    expect(compacted[0]?.role).toBe('system')
    // First non-system message must not be an orphan tool.
    expect(compacted[1]?.role).toBe('assistant')
    expect(compacted[1]?.tool_calls?.length).toBeGreaterThan(0)
    expect(compacted[2]?.role).toBe('tool')

    const roles = compacted.map((m) => m.role)
    for (let i = 0; i < roles.length; i += 1) {
      if (roles[i] !== 'tool') continue
      const prev = compacted[i - 1]
      const okPrev =
        prev?.role === 'tool' ||
        (prev?.role === 'assistant' && (prev.tool_calls?.length ?? 0) > 0)
      expect(okPrev).toBe(true)
    }
  })

  it('returns a copy before the trim round so callers can replace the source array', () => {
    const messages: ChatMessage[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'hi' },
    ]
    const compacted = compactChatMessagesForLongToolLoop(messages, 6)
    expect(compacted).not.toBe(messages)
    messages.length = 0
    expect(compacted).toEqual([
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'hi' },
    ])
  })
})
