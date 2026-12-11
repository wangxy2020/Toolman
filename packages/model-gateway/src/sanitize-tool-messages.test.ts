import { describe, expect, it } from 'vitest'
import type { ChatMessage } from './types.js'
import { sanitizeChatMessagesForToolPairing } from './sanitize-tool-messages.js'

describe('sanitizeChatMessagesForToolPairing', () => {
  it('drops orphan tool messages', () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: 'hi' },
      { role: 'tool', tool_call_id: 'orphan', content: 'x' },
      { role: 'assistant', content: 'ok' },
    ]
    expect(sanitizeChatMessagesForToolPairing(messages)).toEqual([
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'ok' },
    ])
  })

  it('reorders interleaved user screenshots after the tool batch', () => {
    const messages: ChatMessage[] = [
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          { id: 'a', name: 't1', arguments: '{}' },
          { id: 'b', name: 't2', arguments: '{}' },
        ],
      },
      { role: 'tool', tool_call_id: 'a', content: '1' },
      { role: 'user', content: 'shot' },
      { role: 'tool', tool_call_id: 'b', content: '2' },
    ]
    expect(sanitizeChatMessagesForToolPairing(messages).map((m) => m.role)).toEqual([
      'assistant',
      'tool',
      'tool',
      'user',
    ])
  })

  it('strips unanswered tool_calls from the assistant', () => {
    const messages: ChatMessage[] = [
      {
        role: 'assistant',
        content: 'x',
        tool_calls: [
          { id: 'a', name: 't1', arguments: '{}' },
          { id: 'b', name: 't2', arguments: '{}' },
        ],
      },
      { role: 'tool', tool_call_id: 'a', content: '1' },
    ]
    const sanitized = sanitizeChatMessagesForToolPairing(messages)
    expect(sanitized).toEqual([
      {
        role: 'assistant',
        content: 'x',
        tool_calls: [{ id: 'a', name: 't1', arguments: '{}' }],
      },
      { role: 'tool', tool_call_id: 'a', content: '1' },
    ])
  })
})
