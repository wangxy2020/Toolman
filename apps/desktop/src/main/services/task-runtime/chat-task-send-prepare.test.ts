import type { AgentTask } from '@toolman/shared'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const tasks = new Map<string, AgentTask>()

vi.mock('./store', () => ({
  getAgentTask: vi.fn((id: string) => tasks.get(id) ?? null),
  updateAgentTaskRecord: vi.fn((id: string, patch: Partial<AgentTask>) => {
    const next = { ...tasks.get(id)!, ...patch } as AgentTask
    tasks.set(id, next)
    return next
  }),
}))
vi.mock('./resolve-models', () => ({
  resolveTaskPlannerModelId: vi.fn(() => null),
  resolveTaskExecutorModelId: vi.fn(() => null),
}))
vi.mock('./task-event-log', () => ({ clearTaskEventLog: vi.fn() }))
vi.mock('./task-queue/task-resume.service', () => ({
  prepareFailedTaskForRetry: vi.fn((task: AgentTask) => task),
}))
vi.mock('./workflow-task-criteria', () => ({
  syncWorkflowCriteriaOntoTask: vi.fn((task: AgentTask) => task),
}))
vi.mock('./task-workspace.service', () => ({
  resolveTaskToolWorkingDirectory: vi.fn(() => '/tmp/su-test'),
}))
vi.mock('./task-runtime-tool-context', () => ({
  getCachedPlannerToolNames: vi.fn(() => [
    'mcp__sketchup-mcp-server__query_entities',
    'mcp__sketchup-mcp-server__delete_entity',
    'mcp__sketchup-mcp-server__organize_project_entities',
  ]),
}))

import { prepareTaskForChatSend } from './chat-task-send-prepare'

const REQUEST = '1、将模型中的所有门窗都删除，但保留洞口。2、按模型类型创建群组。'

function blockedPlaceholder(title: string, toolName: string) {
  return {
    id: `old-${title}`,
    kind: 'custom' as const,
    title,
    status: 'pending' as const,
    lane: 'branch' as const,
    input: { plannedKind: 'tool', tool: { toolName, argsJson: '{}' } },
    retryCount: 0,
  }
}

describe('prepareTaskForChatSend', () => {
  beforeEach(() => tasks.clear())

  it('rebuilds a pending task whose steps never became tool calls', () => {
    tasks.set('t1', {
      id: 't1',
      title: REQUEST,
      goal: REQUEST,
      status: 'pending',
      history: [
        blockedPlaceholder('查找门构件', 'mcp__sketchup-mcp-server__query_entities'),
        blockedPlaceholder('删除所有门构件', 'mcp__sketchup-mcp-server__delete_entity'),
        blockedPlaceholder('查找窗构件', 'mcp__sketchup-mcp-server__query_entities'),
        blockedPlaceholder('删除所有窗构件', 'mcp__sketchup-mcp-server__delete_entity'),
        blockedPlaceholder('按类型创建群组', 'mcp__sketchup-mcp-server__organize_project_entities'),
      ],
      metadata: { branchMacroApplied: true },
      retryCount: 0,
    } as unknown as AgentTask)

    const prepared = prepareTaskForChatSend('t1', REQUEST)

    expect(prepared.history.map((step) => [step.kind, step.title])).toEqual([
      ['tool', '查找门构件'],
      ['tool', '删除所有门构件'],
      ['tool', '查找窗构件'],
      ['tool', '删除所有窗构件'],
      ['tool', '按类型创建群组'],
    ])
    expect(prepared.history.some((step) => step.id.startsWith('old-'))).toBe(false)
  })

  it('clears the previous modeling attempt counter when a failed run is resent', () => {
    const goal = '工作区中有一份PLY.dwg图纸，按图纸建模。'
    tasks.set('t2', {
      id: 't2',
      title: goal,
      goal,
      status: 'failed',
      history: [
        {
          id: 'old-pipeline',
          kind: 'tool',
          title: 'toolman_floorplan_model_pipeline',
          status: 'failed',
          lane: 'trunk',
          input: { toolName: 'toolman_floorplan_model_pipeline', argsJson: '{}' },
          retryCount: 0,
        },
      ],
      metadata: {
        modelPipelineAttempts: 2,
        floorplanGeometryReady: false,
        lastGapKey: '还没有执行 execute_project_model',
        executorFailureReason: '模型服务出错',
      },
      retryCount: 0,
    } as unknown as AgentTask)

    const prepared = prepareTaskForChatSend('t2', goal)

    expect(prepared.history).toEqual([])
    expect(prepared.metadata?.modelPipelineAttempts).toBeUndefined()
    expect(prepared.metadata?.floorplanGeometryReady).toBeUndefined()
    expect(prepared.metadata?.lastGapKey).toBeUndefined()
    expect(prepared.metadata?.executorFailureReason).toBeUndefined()
  })

  it('does not start a floorplan modeling resend with an organize macro from the prior summary', () => {
    const goal = [
      '工作区中有一份PLY.dwg图纸，按右下角的平面图建模。',
      '',
      '【前序分析摘要】',
      '✗ organize_project_entities',
      '文件：/Users/wangxy/su test/design_model.json',
    ].join('\n')
    tasks.set('t3', {
      id: 't3',
      title: goal,
      goal,
      status: 'failed',
      history: [],
      metadata: {},
      retryCount: 0,
    } as unknown as AgentTask)

    const prepared = prepareTaskForChatSend('t3', goal)

    expect(prepared.history).toEqual([])
    expect(prepared.metadata?.branchMacroApplied).toBe(false)
    expect(prepared.metadata?.branchMacroIntent).toBeUndefined()
  })
})
