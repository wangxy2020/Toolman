import { describe, expect, it, vi, beforeEach } from 'vitest'

import type { AgentTask } from '@toolman/shared'

vi.mock('./task-queue.service', () => ({
  enqueueTaskRun: vi.fn(),
}))

vi.mock('../store', () => ({
  getAgentTask: vi.fn(),
  getGlobalAgentTaskLock: vi.fn(),
  listAgentTasksByWorkspace: vi.fn(),
  releaseAgentTaskLock: vi.fn(),
  updateAgentTaskRecord: vi.fn(),
}))

import {
  getAgentTask,
  getGlobalAgentTaskLock,
  listAgentTasksByWorkspace,
  releaseAgentTaskLock,
  updateAgentTaskRecord,
} from '../store'
import { enqueueTaskRun } from './task-queue.service'
import {
  isTaskResumable,
  listResumableTasks,
  normalizeInterruptedTask,
  prepareFailedTaskForRetry,
  releaseStaleTaskLockOnStartup,
  resumeTaskIfNeeded,
} from './task-resume.service'

const baseTask = (): AgentTask => ({
  id: '550e8400-e29b-41d4-a716-446655440000',
  workspaceId: '00000000-0000-0000-0000-000000000002',
  title: 'Resume test',
  status: 'executing',
  retryCount: 0,
  history: [
    {
      id: '550e8400-e29b-41d4-a716-446655440001',
      kind: 'tool',
      title: 'Run',
      status: 'running',
      retryCount: 0,
    },
  ],
  budget: {
    preset: 'network',
    maxPlannerTokens: 8000,
    maxExecutorTokensPerStep: 4000,
    maxReflectionTokens: 4000,
    maxTotalTokens: 120_000,
    maxSteps: 30,
    used: { planner: 0, executor: 0, reflection: 0, total: 0 },
  },
  metadata: {},
  createdAt: Date.now(),
  updatedAt: Date.now(),
})

describe('isTaskResumable', () => {
  it('accepts active and pending runnable tasks', () => {
    expect(isTaskResumable(baseTask())).toBe(true)
    expect(isTaskResumable({ ...baseTask(), status: 'completed' })).toBe(false)
    expect(isTaskResumable({ ...baseTask(), status: 'paused' })).toBe(false)
  })
})

describe('normalizeInterruptedTask', () => {
  beforeEach(() => {
    vi.mocked(updateAgentTaskRecord).mockReset()
  })

  it('resets running steps back to pending', () => {
    let task = baseTask()
    vi.mocked(updateAgentTaskRecord).mockImplementation((_taskId, patch) => {
      task = {
        ...task,
        ...patch,
        history: patch.history ?? task.history,
      } as AgentTask
      return task
    })

    const result = normalizeInterruptedTask(task)

    expect(result.status).toBe('pending')
    expect(result.history[0]?.status).toBe('pending')
  })
})

describe('releaseStaleTaskLockOnStartup', () => {
  beforeEach(() => {
    vi.mocked(getGlobalAgentTaskLock).mockReset()
    vi.mocked(getAgentTask).mockReset()
    vi.mocked(releaseAgentTaskLock).mockReset()
  })

  it('releases lock when holder is no longer active', () => {
    vi.mocked(getGlobalAgentTaskLock).mockReturnValue({
      taskId: baseTask().id,
      workerId: 'dead-worker',
      acquiredAt: Date.now(),
    })
    vi.mocked(getAgentTask).mockReturnValue({ ...baseTask(), status: 'completed' })

    releaseStaleTaskLockOnStartup()

    expect(releaseAgentTaskLock).toHaveBeenCalledWith(baseTask().id)
  })
})

describe('resumeTaskIfNeeded', () => {
  beforeEach(() => {
    vi.mocked(getAgentTask).mockReset()
    vi.mocked(updateAgentTaskRecord).mockReset()
    vi.mocked(enqueueTaskRun).mockReset()
  })

  it('enqueues resumable tasks', () => {
    const task = baseTask()
    vi.mocked(getAgentTask).mockReturnValue(task)
    vi.mocked(updateAgentTaskRecord).mockImplementation((_taskId, patch) => ({
      ...task,
      ...patch,
      history: patch.history ?? task.history,
    }) as AgentTask)

    expect(resumeTaskIfNeeded(task.id)).toBe(true)
    expect(enqueueTaskRun).toHaveBeenCalled()
  })

  it('skips terminal tasks', () => {
    vi.mocked(getAgentTask).mockReturnValue({ ...baseTask(), status: 'completed' })
    expect(resumeTaskIfNeeded(baseTask().id)).toBe(false)
    expect(enqueueTaskRun).not.toHaveBeenCalled()
  })
})

describe('listResumableTasks', () => {
  it('filters workspace tasks', () => {
    vi.mocked(listAgentTasksByWorkspace).mockReturnValue([
      baseTask(),
      { ...baseTask(), id: '550e8400-e29b-41d4-a716-446655440099', status: 'completed' },
    ])

    const items = listResumableTasks('00000000-0000-0000-0000-000000000002')
    expect(items).toHaveLength(1)
  })
})

describe('prepareFailedTaskForRetry', () => {
  beforeEach(() => {
    vi.mocked(updateAgentTaskRecord).mockReset()
  })

  it('keeps completed steps and reopens failed ones', () => {
    let task: AgentTask = {
      ...baseTask(),
      status: 'failed',
      retryCount: 3,
      metadata: { executorFailureReason: 'network timeout' },
      history: [
        {
          id: '550e8400-e29b-41d4-a716-446655440001',
          kind: 'tool',
          title: 'Done',
          status: 'completed',
          retryCount: 0,
        },
        {
          id: '550e8400-e29b-41d4-a716-446655440002',
          kind: 'tool',
          title: 'Failed step',
          status: 'failed',
          error: 'network timeout',
          retryCount: 2,
        },
        {
          id: '550e8400-e29b-41d4-a716-446655440003',
          kind: 'tool',
          title: 'Pending later',
          status: 'pending',
          retryCount: 0,
        },
      ],
    }
    vi.mocked(updateAgentTaskRecord).mockImplementation((_taskId, patch) => {
      task = {
        ...task,
        ...patch,
        history: patch.history ?? task.history,
        metadata: patch.metadata ?? task.metadata,
      } as AgentTask
      return task
    })

    const result = prepareFailedTaskForRetry(task)
    expect(result.status).toBe('pending')
    expect(result.retryCount).toBe(0)
    expect(result.history[0]?.status).toBe('completed')
    expect(result.history[1]?.status).toBe('pending')
    expect(result.history[1]?.error).toBeUndefined()
    expect(result.history[2]?.status).toBe('pending')
    expect(result.metadata.executorFailureReason).toBeUndefined()
  })

  it('repairs empty bash steps so retry is not a no-op failure loop', () => {
    let task: AgentTask = {
      ...baseTask(),
      status: 'failed',
      title: '整理目录',
      goal: '整理目录',
      history: [
        {
          id: '550e8400-e29b-41d4-a716-446655440002',
          kind: 'tool',
          title: 'Bad bash',
          status: 'failed',
          error: '缺少 command',
          retryCount: 3,
          input: { toolName: 'bash', argsJson: '{}' },
        },
      ],
    }
    vi.mocked(updateAgentTaskRecord).mockImplementation((_taskId, patch) => {
      task = {
        ...task,
        ...patch,
        history: patch.history ?? task.history,
        metadata: patch.metadata ?? task.metadata,
      } as AgentTask
      return task
    })

    const result = prepareFailedTaskForRetry(task)
    const step = result.history[0]
    expect(step?.status).toBe('pending')
    expect(step?.input).toEqual({
      toolName: 'fs_list',
      argsJson: JSON.stringify({ path: '.' }),
    })
  })

  it('demotes soft-failed import/execute marked completed so retry reopens pipeline', () => {
    let task: AgentTask = {
      ...baseTask(),
      status: 'failed',
      title: '按解析结果、P3 建模',
      goal: '按解析结果、P3 建模',
      history: [
        {
          id: '550e8400-e29b-41d4-a716-446655440021',
          kind: 'tool',
          title: '导入',
          status: 'completed',
          retryCount: 0,
          input: {
            toolName: 'mcp__sketchup-mcp-server__import_source_pipeline',
            argsJson: '{}',
          },
          output: {
            text: 'Import source pipeline failed: File not found: /tmp/design_model.json',
          },
        },
        {
          id: '550e8400-e29b-41d4-a716-446655440022',
          kind: 'tool',
          title: '落模',
          status: 'completed',
          retryCount: 0,
          input: {
            toolName: 'mcp__sketchup-mcp-server__execute_project_model',
            argsJson: '{}',
          },
          output: {
            text: 'Project execution failed: File not found: /tmp/design_model.json',
          },
        },
        {
          id: '550e8400-e29b-41d4-a716-446655440023',
          kind: 'tool',
          title: '分组',
          status: 'failed',
          retryCount: 3,
          input: {
            toolName: 'mcp__sketchup-mcp-server__organize_project_entities',
            argsJson: '{}',
          },
          error: 'No design_model.json and scene query returned no entities.',
        },
      ],
    }
    vi.mocked(updateAgentTaskRecord).mockImplementation((_taskId, patch) => {
      task = {
        ...task,
        ...patch,
        history: patch.history ?? task.history,
        metadata: patch.metadata ?? task.metadata,
      } as AgentTask
      return task
    })

    const result = prepareFailedTaskForRetry(task)
    expect(result.history[0]?.status).toBe('pending')
    expect(result.history[1]?.status).toBe('pending')
    expect(result.history[2]?.status).toBe('pending')
  })

  it('reopens false-completed tasks so continue is available after crash/soft-continue', () => {
    let task: AgentTask = {
      ...baseTask(),
      status: 'completed',
      title: '整理目录',
      goal: '整理目录',
      history: [
        {
          id: '550e8400-e29b-41d4-a716-446655440010',
          kind: 'tool',
          title: 'Done',
          status: 'completed',
          retryCount: 0,
        },
      ],
    }
    vi.mocked(updateAgentTaskRecord).mockImplementation((_taskId, patch) => {
      task = {
        ...task,
        ...patch,
        history: patch.history ?? task.history,
        metadata: patch.metadata ?? task.metadata,
      } as AgentTask
      return task
    })

    const result = prepareFailedTaskForRetry(task)
    expect(result.status).toBe('pending')
    expect(result.history[0]?.status).toBe('completed')
  })
})
