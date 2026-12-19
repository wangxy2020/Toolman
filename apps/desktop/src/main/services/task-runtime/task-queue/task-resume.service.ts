import { randomUUID } from 'node:crypto'

import {
  isActiveTaskStatus,
  resolveTaskStepLane,
  summarizeTaskLaneProgress,
  type AgentTask,
  type TaskStepRecord,
} from '@toolman/shared'

import { logStructured } from '../../structured-log.service'
import {
  hasPendingToolSteps,
  runTaskOrchestrator,
  type TaskOrchestratorOptions,
} from '../orchestrator/orchestrator.service'
import { resolveTaskDomainAdapter } from '../domains/registry'
import { describeIncompleteToolArgs } from '../planner/plan-to-steps'
import {
  demoteIneffectiveSketchUpCompletedSteps,
  preserveBranchStepsOnContinue,
} from '../sketchup-history-merge'
import { isTerminalTaskStatus } from '../state-machine'
import {
  getAgentTask,
  getGlobalAgentTaskLock,
  listAgentTasksByWorkspace,
  releaseAgentTaskLock,
  updateAgentTaskRecord,
} from '../store'
import { enqueueTaskRun, scheduleTaskRun } from './task-queue.service'

export function isTaskResumable(task: AgentTask): boolean {
  if (isTerminalTaskStatus(task.status) || task.status === 'paused') {
    return false
  }
  if (isActiveTaskStatus(task.status)) {
    return true
  }
  if (task.status === 'pending') {
    return task.history.length === 0 || hasPendingToolSteps(task)
  }
  return false
}

export function releaseStaleTaskLockOnStartup(): void {
  const lock = getGlobalAgentTaskLock()
  if (!lock) return

  const holder = getAgentTask(lock.taskId)
  if (!holder || !isActiveTaskStatus(holder.status)) {
    releaseAgentTaskLock(lock.taskId)
    logStructured('task-runtime', 'info', `released stale task lock: taskId=${lock.taskId}`)
  }
}

export function normalizeInterruptedTask(task: AgentTask): AgentTask {
  if (task.status === 'planning' || task.status === 'reflecting') {
    return updateAgentTaskRecord(task.id, { status: 'pending', currentStepId: null })
  }

  if (task.status === 'executing' || task.status === 'retrying') {
    const history = task.history.map((step) =>
      step.status === 'running'
        ? {
            ...step,
            status: 'pending' as const,
            startedAt: undefined,
            finishedAt: undefined,
          }
        : step,
    )
    const nextStatus = hasPendingToolSteps({ ...task, history }) ? 'pending' : task.status
    return updateAgentTaskRecord(task.id, {
      status: nextStatus,
      history,
      currentStepId: null,
    })
  }

  return task
}

const FAILURE_METADATA_KEYS = [
  'orchestratorFailureReason',
  'stageGateFailureReason',
  'executorFailureReason',
] as const

function isEmptyBashStep(step: TaskStepRecord): boolean {
  if (step.kind !== 'tool' || !step.input || typeof step.input !== 'object') return false
  const input = step.input as { toolName?: unknown; argsJson?: unknown }
  const toolName = typeof input.toolName === 'string' ? input.toolName : ''
  const base = toolName.includes('__') ? (toolName.split('__').pop() ?? toolName) : toolName
  if (base.toLowerCase() !== 'bash') return false
  try {
    const args = JSON.parse(typeof input.argsJson === 'string' ? input.argsJson : '{}') as {
      command?: unknown
    }
    return typeof args.command !== 'string' || !args.command.trim()
  } catch {
    return true
  }
}

function isBrokenCaptureDesignStep(step: TaskStepRecord): boolean {
  const toolName = typeof step.input?.toolName === 'string' ? step.input.toolName : ''
  if (!/capture_design/i.test(toolName)) return false
  try {
    const args = JSON.parse(
      typeof step.input?.argsJson === 'string' ? step.input.argsJson : '{}',
    ) as { output_path?: unknown }
    return typeof args.output_path !== 'string' || !args.output_path.trim()
  } catch {
    return true
  }
}

function repairCaptureDesignArgs(step: TaskStepRecord): TaskStepRecord {
  return {
    ...step,
    status: 'pending',
    error: undefined,
    startedAt: undefined,
    finishedAt: undefined,
    retryCount: 0,
      input: {
        toolName:
          typeof step.input?.toolName === 'string'
            ? step.input.toolName
            : 'mcp__sketchup-mcp-server__capture_design',
        argsJson: JSON.stringify({
          output_path: 'p7_capture.png',
          width: 1920,
          height: 1080,
        }),
      },
  }
}

function repairBrokenPendingHistory(task: AgentTask, history: TaskStepRecord[]): TaskStepRecord[] {
  const patched = history.map((step) => {
    if (
      (step.status === 'pending' || step.status === 'failed') &&
      isBrokenCaptureDesignStep(step)
    ) {
      return repairCaptureDesignArgs(step)
    }
    return step
  })

  const broken = patched.some(
    (step) =>
      (step.status === 'pending' || step.status === 'failed') &&
      (isEmptyBashStep(step) || /缺少 command/i.test(step.error ?? '')),
  )
  if (!broken) return patched

  const goal = task.goal?.trim() || task.title

  const adapter = resolveTaskDomainAdapter(task)
  if (adapter.mergeHistoryOnRetry) {
    // SketchUp resumes in agent-loop; never invent a planner checklist via repairPlan.
    const continuePlan =
      adapter.id === 'sketchup'
        ? { goal, summary: 'retry', steps: [] }
        : adapter.repairPlan({ goal, summary: 'retry', steps: [] }, task)
    try {
      // Pass full patched history so merge can preserve branch steps.
      const nextSteps = adapter.mergeHistoryOnRetry(task, continuePlan, patched)
      logStructured(
        'task-runtime',
        'info',
        `task retry repaired via ${adapter.id} adapter: ${task.id} steps=${nextSteps.length}`,
      )
      return nextSteps
    } catch (error) {
      logStructured(
        'task-runtime',
        'warn',
        `task retry adapter repair failed: ${task.id} adapter=${adapter.id} error=${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  return patched.map((step) => {
    if (step.status === 'completed' || !isEmptyBashStep(step)) return step
    return {
      ...step,
      status: 'pending' as const,
      error: undefined,
      startedAt: undefined,
      finishedAt: undefined,
      retryCount: 0,
      input: {
        toolName: 'fs_list',
        argsJson: JSON.stringify({ path: '.' }),
      },
    }
  })
}

/**
 * Reopen a terminal task for continue:
 * - keep completed steps
 * - reset failed/running → pending
 * - repair empty bash / inject SketchUp phased plan when nothing left to run
 * - clear failure metadata
 */
export function prepareFailedTaskForRetry(task: AgentTask): AgentTask {
  if (task.status !== 'failed' && task.status !== 'cancelled' && task.status !== 'completed') {
    return task
  }

  // Soft-failed import/execute marked "completed" must reopen or organize-only retries burn out.
  let history = demoteIneffectiveSketchUpCompletedSteps(task.history).map((step) => {
    if (step.status !== 'failed' && step.status !== 'running') {
      return step
    }
    const toolName = typeof step.input?.toolName === 'string' ? step.input.toolName : ''
    const argsJson = typeof step.input?.argsJson === 'string' ? step.input.argsJson : '{}'
    // Empty bash / broken capture_design are repaired below — do not skip them here.
    if (isEmptyBashStep(step) || isBrokenCaptureDesignStep(step)) {
      return {
        ...step,
        status: 'pending' as const,
        error: undefined,
        startedAt: undefined,
        finishedAt: undefined,
        retryCount: 0,
      }
    }
    const incomplete = describeIncompleteToolArgs(toolName, argsJson)
    if (incomplete) {
      return {
        ...step,
        status: 'skipped' as const,
        error: `参数不完整已跳过：${incomplete}`,
        finishedAt: Date.now(),
      }
    }
    return {
      ...step,
      status: 'pending' as const,
      error: undefined,
      startedAt: undefined,
      finishedAt: undefined,
      retryCount: 0,
    }
  })
  history = repairBrokenPendingHistory(task, history)

  const goal = task.goal?.trim() || task.title
  const adapter = resolveTaskDomainAdapter(task)
  const lanePreview = summarizeTaskLaneProgress({ ...task, history })
  const trunkDone =
    lanePreview.trunkTotal > 0 && lanePreview.trunkCompleted >= lanePreview.trunkTotal
  const branchOpen = history.some(
    (step) =>
      resolveTaskStepLane(step) === 'branch' &&
      (step.status === 'pending' || step.status === 'failed' || step.status === 'running'),
  )

  if (adapter.id === 'sketchup') {
    // Agent-loop drains pending branch steps; keep demoted history only.
    if (adapter.mergeHistoryOnRetry) {
      try {
        history = adapter.mergeHistoryOnRetry(task, { goal, summary: 'continue', steps: [] }, history)
      } catch (error) {
        logStructured(
          'task-runtime',
          'warn',
          `task continue sketchup merge failed: ${task.id} error=${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }
    if (trunkDone && branchOpen) {
      history = [
        ...history.filter((step) => resolveTaskStepLane(step) !== 'branch'),
        ...preserveBranchStepsOnContinue(history),
      ]
    }
    logStructured(
      'task-runtime',
      'info',
      `task continue via agent-loop: ${task.id} pending=${history.filter((s) => s.status === 'pending').length}`,
    )
  } else if (adapter.mergeHistoryOnRetry && !(trunkDone && branchOpen)) {
    const continuePlan = adapter.repairPlan({ goal, summary: 'continue', steps: [] }, task)
    try {
      history = adapter.mergeHistoryOnRetry(task, continuePlan, history)
      logStructured(
        'task-runtime',
        'info',
        `task continue merged via ${adapter.id}: ${task.id} steps=${history.length} pending=${history.filter((s) => s.status === 'pending').length}`,
      )
    } catch (error) {
      logStructured(
        'task-runtime',
        'warn',
        `task continue adapter merge failed: ${task.id} adapter=${adapter.id} error=${error instanceof Error ? error.message : String(error)}`,
      )
    }
  } else if (trunkDone && branchOpen) {
    history = [
      ...history.filter((step) => resolveTaskStepLane(step) !== 'branch'),
      ...preserveBranchStepsOnContinue(history),
    ]
    logStructured(
      'task-runtime',
      'info',
      `task continue branch-only: ${task.id} pending=${history.filter((s) => s.status === 'pending').length}`,
    )
  }

  const metadata = { ...task.metadata }
  for (const key of FAILURE_METADATA_KEYS) {
    delete metadata[key]
  }
  delete metadata.lastReflection

  return updateAgentTaskRecord(task.id, {
    status: 'pending',
    history,
    currentStepId: null,
    retryCount: 0,
    metadata,
  })
}

export function listResumableTasks(workspaceId: string, limit = 100): AgentTask[] {
  return listAgentTasksByWorkspace(workspaceId, limit).filter(isTaskResumable)
}

export function resumeTaskIfNeeded(taskId: string): boolean {
  const task = getAgentTask(taskId)
  if (!task || !isTaskResumable(task)) {
    return false
  }

  const normalized = normalizeInterruptedTask(task)
  const skipPlan = normalized.history.length > 0 && hasPendingToolSteps(normalized)
  enqueueTaskRun(normalized.id, { skipPlan, workerId: `resume-${taskId.slice(0, 8)}` })
  return true
}

export function bootstrapTaskWorkerResume(workspaceId: string): void {
  releaseStaleTaskLockOnStartup()

  const tasks = listResumableTasks(workspaceId)
  if (tasks.length === 0) {
    return
  }

  logStructured('task-runtime', 'info', `task worker resume: count=${tasks.length}`)

  for (const task of tasks) {
    resumeTaskIfNeeded(task.id)
  }
}

export async function awaitTaskRun(
  taskId: string,
  options: TaskOrchestratorOptions = {},
): Promise<AgentTask> {
  const task = getAgentTask(taskId)
  if (!task) {
    throw new Error('任务不存在')
  }

  if (isTaskResumable(task)) {
    const normalized = normalizeInterruptedTask(task)
    const skipPlan =
      options.skipPlan ?? (normalized.history.length > 0 && hasPendingToolSteps(normalized))
    return scheduleTaskRun(taskId, {
      ...options,
      skipPlan,
      workerId: options.workerId ?? `await-${randomUUID().slice(0, 8)}`,
    })
  }

  return runTaskOrchestrator({ taskId, workerId: options.workerId, skipPlan: options.skipPlan }, options)
}
