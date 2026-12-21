import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ProviderError, type ChatMessage } from '@toolman/model-gateway'

const calls: ChatMessage[][] = []
const failures: ProviderError[] = []

vi.mock('./stream-completion', () => ({
  getModelGateway: () => ({
    chatStream: async function* (_config: unknown, params: { messages: ChatMessage[] }) {
      const failure = failures.shift()
      if (failure) throw failure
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
    failures.length = 0
  })

  it('retries a round after a retryable provider error', async () => {
    vi.useFakeTimers()
    try {
      failures.push(new ProviderError('HTTP 429', true))
      const run = runHeadlessToolLoop({
        providerConfig: { type: 'openai' } as never,
        model: 'm',
        messages: [{ role: 'user', content: 'go' }],
        tools: [],
        maxRounds: 1,
        executeTool: async () => ({ result: 'ok' }),
      })
      await vi.advanceTimersByTimeAsync(3_000)
      const result = await run
      expect(calls).toHaveLength(1)
      expect(result.hitRoundLimit).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not retry a non-retryable provider error', async () => {
    failures.push(new ProviderError('bad request', false))
    await expect(
      runHeadlessToolLoop({
        providerConfig: { type: 'openai' } as never,
        model: 'm',
        messages: [{ role: 'user', content: 'go' }],
        tools: [],
        maxRounds: 1,
        executeTool: async () => ({ result: 'ok' }),
      }),
    ).rejects.toThrow('bad request')
    expect(calls).toHaveLength(0)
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
