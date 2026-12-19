import type { AgentTask } from '@toolman/shared'
import {
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'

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

import {
  prepareTaskForChatSend,
} from './chat-task-send-prepare'

describe('prepareTaskForChatSend', () => {
  beforeEach(() => tasks.clear())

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

})
