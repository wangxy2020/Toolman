import { describe, expect, it } from 'vitest'
import { resolveLongTaskAttachment } from './long-task-attach.js'

describe('resolveLongTaskAttachment', () => {
  it('attaches SketchUp modeling goals with a fresh task', () => {
    const result = resolveLongTaskAttachment({
      userText: '按平面图在SU中建模',
      hasSketchUpMcp: true,
    })
    expect(result.attach).toBe(true)
    expect(result.domainId).toBe('sketchup')
    expect(result.reuseSessionTask).toBe(false)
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

  it('treats confirm-after-parse modeling as continue intent', () => {
    const result = resolveLongTaskAttachment({
      userText: '按解析结果、P3 建模',
      hasSketchUpMcp: true,
      activeTask: {
        id: '550e8400-e29b-41d4-a716-446655440099',
        status: 'failed',
      },
    })
    expect(result.attach).toBe(true)
    expect(result.continueIntent).toBe(true)
    expect(result.preferExistingTaskId).toBe('550e8400-e29b-41d4-a716-446655440099')
  })

  it('honors explicit taskId', () => {
    const result = resolveLongTaskAttachment({
      userText: '随便',
      explicitTaskId: '550e8400-e29b-41d4-a716-446655440001',
    })
    expect(result.attach).toBe(true)
    expect(result.preferExistingTaskId).toBe('550e8400-e29b-41d4-a716-446655440001')
  })

  it('skips tiny greetings even with SketchUp MCP', () => {
    const result = resolveLongTaskAttachment({
      userText: '你好',
      hasSketchUpMcp: true,
    })
    expect(result.attach).toBe(false)
  })

  it('reuses completed SketchUp task for small incremental edits', () => {
    const result = resolveLongTaskAttachment({
      userText: '沙发左移 20cm',
      hasSketchUpMcp: true,
      activeTask: {
        id: '550e8400-e29b-41d4-a716-446655440099',
        status: 'completed',
      },
    })
    expect(result.attach).toBe(true)
    expect(result.branchOnlyEdit).toBe(true)
    expect(result.reuseSessionTask).toBe(true)
    expect(result.preferExistingTaskId).toBe('550e8400-e29b-41d4-a716-446655440099')
    expect(result.goal).toBe('沙发左移 20cm')
  })

  it('continues the same parse task when the user confirms', () => {
    const result = resolveLongTaskAttachment({
      userText: '确认',
      priorAssistantText: '识别完成，落模前请确认 2 项',
      hasSketchUpMcp: true,
      activeTask: {
        id: '550e8400-e29b-41d4-a716-446655440099',
        status: 'completed',
      },
    })
    expect(result.attach).toBe(true)
    expect(result.continueIntent).toBe(true)
    expect(result.preferExistingTaskId).toBe('550e8400-e29b-41d4-a716-446655440099')
    expect(result.reuseSessionTask).toBe(true)
  })

  it('starts a fresh SketchUp task for full rebuild after completed model', () => {
    const result = resolveLongTaskAttachment({
      userText: '按平面图重新建模',
      hasSketchUpMcp: true,
      activeTask: {
        id: '550e8400-e29b-41d4-a716-446655440099',
        status: 'completed',
      },
    })
    expect(result.attach).toBe(true)
    expect(result.branchOnlyEdit).toBeUndefined()
    expect(result.reuseSessionTask).toBe(false)
    expect(result.preferExistingTaskId).toBeUndefined()
  })
})
