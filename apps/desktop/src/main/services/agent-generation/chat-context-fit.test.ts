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

  it('keeps the user request when old tool batches are dropped', () => {
    const messages: ChatMessage[] = [
      { role: 'system', content: 'sys' },
      {
        role: 'user',
        content: [
          { type: 'text', text: '把三层的墙改成 240 厚' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
        ],
      },
    ]
    for (let i = 0; i < 30; i += 1) {
      const id = `call_${i}`
      messages.push(assistantWithTools(id), toolResult(id, `result-${i}`))
    }

    const compacted = compactChatMessagesForLongToolLoop(messages, 30)
    expect(compacted[1]).toEqual({ role: 'user', content: '把三层的墙改成 240 厚\n[图片已省略]' })
    expect(compacted.filter((m) => m.role === 'tool')).toHaveLength(12)
    expect(compacted[2]?.role).toBe('assistant')
  })

  it('drops old tool batches in one block so the kept prefix stays the same for later rounds', () => {
    const messages: ChatMessage[] = [{ role: 'system', content: 'sys' }]
    for (let i = 0; i < 21; i += 1) {
      const id = `call_${i}`
      messages.push(assistantWithTools(id), toolResult(id, `result-${i}`))
    }
    const first = compactChatMessagesForLongToolLoop(messages, 21)
    expect(first.filter((m) => m.role === 'tool')).toHaveLength(12)
    first.push(assistantWithTools('call_21'), toolResult('call_21', 'result-21'))
    const second = compactChatMessagesForLongToolLoop(first, 22)
    expect(second.slice(0, first.length)).toEqual(first)
  })

  it('keeps the full-result pointer when a long tool result is cut, and cuts it the same way again', () => {
    const long = `${'x'.repeat(13_000)}\n…（完整结果共 13000 字符，需要时用 fs_read 读取 .toolman/tasks/t/tool-results/a.txt）`
    const messages: ChatMessage[] = [{ role: 'system', content: 'sys' }, assistantWithTools('a'), toolResult('a', long)]
    const once = compactChatMessagesForLongToolLoop(messages, 8)
    const text = String(once.at(-1)?.content)
    expect(text.endsWith('fs_read 读取 .toolman/tasks/t/tool-results/a.txt）')).toBe(true)
    expect(text).toContain('…(已压缩工具输出)')
    expect(compactChatMessagesForLongToolLoop(once, 9)).toEqual(once)
  })

  it('honors the caller trim round', () => {
    const messages: ChatMessage[] = [{ role: 'system', content: 'sys' }]
    for (let i = 0; i < 24; i += 1) {
      const id = `call_${i}`
      messages.push(assistantWithTools(id), toolResult(id, `result-${i}`))
    }
    expect(compactChatMessagesForLongToolLoop(messages, 6, 6).filter((m) => m.role === 'tool')).toHaveLength(12)
    expect(compactChatMessagesForLongToolLoop(messages, 6).filter((m) => m.role === 'tool')).toHaveLength(24)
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
