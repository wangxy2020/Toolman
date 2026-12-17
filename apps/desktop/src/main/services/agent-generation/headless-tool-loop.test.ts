import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatMessage } from '@toolman/model-gateway'

const calls: ChatMessage[][] = []

vi.mock('./stream-completion', () => ({
  getModelGateway: () => ({
    chatStream: async function* (_config: unknown, params: { messages: ChatMessage[] }) {
      calls.push(params.messages.map((message) => ({ ...message })))
      const round = calls.length
      yield {
        type: 'done',
        toolCalls: [{ id: `call_${round}`, name: 'ping', arguments: '{}' }],
      }
    },
  }),
}))

import { runHeadlessToolLoop } from './headless-tool-loop'

describe('runHeadlessToolLoop', () => {
  beforeEach(() => {
    calls.length = 0
  })

  it('keeps the conversation after the early compact threshold', async () => {
    const messages: ChatMessage[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: '按图纸建模' },
    ]

    await runHeadlessToolLoop({
      providerConfig: { type: 'ollama' } as never,
      model: 'gemma4',
      messages,
      tools: [],
      maxRounds: 7,
      compactAfterRounds: 6,
      executeTool: async () => ({ result: '{"status":"ok"}' }),
    })

    expect(calls).toHaveLength(7)
    expect(calls.every((request) => request.length > 0)).toBe(true)
    expect(calls[6]?.some((message) => message.role === 'system')).toBe(true)
    expect(calls[6]?.some((message) => message.role === 'user')).toBe(true)
    expect(messages.length).toBeGreaterThan(0)
  })
})
