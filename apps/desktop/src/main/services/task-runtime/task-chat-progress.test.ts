import { describe, expect, it } from 'vitest'

import {
  formatTaskEventThinkingLine,
  formatTaskProgressThinkingText,
  formatTaskProgressVisibleText,
} from './task-chat-progress'

describe('task-chat-progress', () => {
  it('formats step events as progress lines', () => {
    expect(
      formatTaskEventThinkingLine({
        type: 'task.step.started',
        taskId: 't',
        workspaceId: 'w',
        timestamp: 1,
        stepId: 's',
        stepKind: 'tool',
        stepTitle: 'P1 桥接检查',
      } as never),
    ).toBe('· 步骤开始：P1 桥接检查')
  })

  it('keeps a short visible progress window with header', () => {
    const lines = Array.from({ length: 14 }, (_, index) => `· 步骤 ${index + 1}`)
    const text = formatTaskProgressVisibleText(lines)
    expect(text.startsWith('⏳ 长任务执行中…')).toBe(true)
    expect(text).toContain('更早 8 步已省略')
    expect(text).toContain('· 步骤 14')
    expect(text).not.toContain('· 步骤 1\n')
  })

  it('keeps thinking process lines visible in the bubble', () => {
    const lines = Array.from({ length: 14 }, (_, index) => `· 步骤开始：P${index + 1}`)
    const text = formatTaskProgressThinkingText(lines)
    expect(text).toContain('· 步骤开始：P1')
    expect(text).toContain('· 步骤开始：P14')
  })
})
