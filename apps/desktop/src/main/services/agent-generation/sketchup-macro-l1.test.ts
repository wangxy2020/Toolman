import { describe, expect, it, vi } from 'vitest'

vi.mock('../tool-executor/handlers', () => ({
  executeToolCall: vi.fn(async (toolName: string) => {
    if (toolName.includes('create_box')) {
      return JSON.stringify({ status: 'success', entity_id: '1' })
    }
    return '{}'
  }),
}))

import { executeToolCall } from '../tool-executor/handlers'
import { tryRunSketchUpMacroInL1 } from './sketchup-macro-l1'

function mockStream() {
  const texts: string[] = []
  const tools: Array<{ name: string; status: string }> = []
  return {
    texts,
    tools,
    stream: {
      buffers: {} as never,
      appendStatus: vi.fn(),
      appendThinking: vi.fn(),
      appendText: (text: string) => {
        texts.push(text)
      },
      emitToolUpdate: (update: { name: string; status: string }) => {
        tools.push({ name: update.name, status: update.status })
      },
      emitThinkingDurationIfNeeded: vi.fn(),
      persistBlocks: vi.fn(),
    },
  }
}

describe('tryRunSketchUpMacroInL1', () => {
  it('returns ran:false without sketchup mcp', async () => {
    const { stream } = mockStream()
    const result = await tryRunSketchUpMacroInL1({
      userText: '用 create_box，边长 1000mm',
      mcpServerIds: [],
      stream,
    })
    expect(result.ran).toBe(false)
    expect(executeToolCall).not.toHaveBeenCalled()
  })

  it('executes create_box macro without model tool calling', async () => {
    const { stream, texts, tools } = mockStream()
    const result = await tryRunSketchUpMacroInL1({
      userText: '用 create_box，边长 1000mm',
      mcpServerIds: ['sketchup-mcp-server'],
      stream,
    })
    expect(result.ran).toBe(true)
    expect(vi.mocked(executeToolCall).mock.calls.some((c) => String(c[0]).includes('create_box'))).toBe(
      true,
    )
    expect(tools.some((t) => t.name.includes('create_box') && t.status === 'done')).toBe(true)
    expect(texts.join('')).toContain('create_box')
  })
})
