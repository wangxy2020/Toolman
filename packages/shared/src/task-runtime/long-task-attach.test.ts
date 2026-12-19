import { describe, expect, it } from 'vitest'
import { resolveLongTaskAttachment } from './long-task-attach.js'

describe('resolveLongTaskAttachment', () => {
  it('sends every SketchUp message to the session task without reading the words', () => {
    for (const userText of ['按平面图在SU中建模', '你好', '沙发左移 20cm', '确认', '按平面图重新建模']) {
      const result = resolveLongTaskAttachment({
        userText,
        hasSketchUpMcp: true,
        activeTask: { id: '550e8400-e29b-41d4-a716-446655440099', status: 'completed' },
      })
      expect(result.attach).toBe(true)
      expect(result.domainId).toBe('sketchup')
      expect(result.reuseSessionTask).toBe(true)
      expect(result.preferExistingTaskId).toBe('550e8400-e29b-41d4-a716-446655440099')
      expect(result.goal).toBe(userText)
    }
  })

  it('attaches a SketchUp message without an active task', () => {
    const result = resolveLongTaskAttachment({ userText: '按平面图在SU中建模', hasSketchUpMcp: true })
    expect(result.attach).toBe(true)
    expect(result.preferExistingTaskId).toBeUndefined()
  })

  it('attaches autonomousMode without SketchUp as generic', () => {
    const result = resolveLongTaskAttachment({
      userText: '整理 notes 目录并导出 CSV',
      autonomousMode: true,
    })
    expect(result.attach).toBe(true)
    expect(result.domainId).toBe('generic')
    expect(result.reuseSessionTask).toBe(true)
  })

  it('prefers active task on continue intent', () => {
    const result = resolveLongTaskAttachment({
      userText: '继续未完成步骤',
      activeTask: {
        id: '550e8400-e29b-41d4-a716-446655440099',
        status: 'failed',
      },
    })
    expect(result.attach).toBe(true)
    expect(result.domainId).toBe('continue')
    expect(result.preferExistingTaskId).toBe('550e8400-e29b-41d4-a716-446655440099')
    expect(result.reuseSessionTask).toBe(true)
    expect(result.continueIntent).toBe(true)
  })

  it('honors explicit taskId', () => {
    const result = resolveLongTaskAttachment({
      userText: '随便',
      explicitTaskId: '550e8400-e29b-41d4-a716-446655440001',
    })
    expect(result.attach).toBe(true)
    expect(result.preferExistingTaskId).toBe('550e8400-e29b-41d4-a716-446655440001')
  })
})
