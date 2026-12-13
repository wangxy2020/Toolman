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
})
