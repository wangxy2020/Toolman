import { describe, expect, it } from 'vitest'
import type { ContentBlock } from '@toolman/shared'

import { isTaskProgressThinkingText, orderContentBlocks } from './message-utils'

describe('orderContentBlocks', () => {
  it('places thinking above tools for long-task stage logs', () => {
    const blocks: ContentBlock[] = [
      { type: 'thinking', text: '· 长任务已启动，正在规划…\n· 步骤开始：P1' },
      { type: 'text', text: '主体已完成，请验收。' },
      {
        type: 'tool',
        toolCallId: '1',
        name: 'get_bridge_info',
        status: 'running',
        result: '',
      },
    ]
    const ordered = orderContentBlocks(blocks)
    expect(ordered.map((block) => block.type)).toEqual(['thinking', 'tool', 'text'])
    expect(ordered[0]?.type === 'thinking' && isTaskProgressThinkingText(ordered[0].text)).toBe(
      true,
    )
  })

  it('places structured task_progress after tools and before text', () => {
    const blocks: ContentBlock[] = [
      {
        type: 'task_progress',
        progress: {
          phase: 'executing',
          summaryLine: '执行中 · P1',
          steps: [{ id: '1', title: 'P1', status: 'running' }],
          events: [{ id: 'e1', text: '· 步骤开始：P1' }],
        },
      },
      { type: 'text', text: '主体已完成，请验收。' },
      {
        type: 'tool',
        toolCallId: '1',
        name: 'get_bridge_info',
        status: 'running',
        result: '',
      },
    ]
    expect(orderContentBlocks(blocks).map((block) => block.type)).toEqual([
      'tool',
      'task_progress',
      'text',
    ])
  })

  it('keeps ordinary thinking above tools', () => {
    const blocks: ContentBlock[] = [
      { type: 'text', text: 'ok' },
      {
        type: 'tool',
        toolCallId: '1',
        name: 'bash',
        status: 'done',
        result: 'ok',
      },
      { type: 'thinking', text: '先分析一下图纸。' },
    ]
    expect(orderContentBlocks(blocks).map((block) => block.type)).toEqual([
      'thinking',
      'tool',
      'text',
    ])
  })
})
