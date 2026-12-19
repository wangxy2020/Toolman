import {
  TaskRunInputSchema,
  isBranchOnlyEditMetadata,
  isTaskBudgetExhausted,
  type AgentTask,
} from '@toolman/shared'

import { logStructured } from '../../structured-log.service'
import { runTaskAgentLoop, TaskAgentLoopError } from '../agent-loop/task-agent-loop'
import { ExecutorError, runTaskExecutor } from '../executor/executor.service'
import { runTaskPlanner } from '../planner/planner.service'
import { getAgentTask, repairTaskWorkspaceRecord, updateAgentTaskRecord } from '../store'
import { isTerminalTaskStatus } from '../state-machine'
import { emitTaskFinished } from '../task-event.service'
import { prepareTaskToolRuntime } from '../task-runtime-tool-context'
import { taskUsesSketchUpAgent } from '../agent-loop/agent-route'
import { syncTaskTokenLimitFromAssistant } from '../sync-task-token-limit'
import { syncWorkflowCriteriaOntoTask } from '../workflow-task-criteria'

/** Safety cap for plan → execute → reflect → replan loops (adaptive short plans). */
const TASK_MAX_ORCHESTRATOR_LOOPS = 32

export class OrchestratorError extends Error {
  constructor(
    message: string,
    readonly code: 'NOT_FOUND' | 'INVALID_STATE' | 'BUDGET_EXHAUSTED' | 'LOOP_LIMIT',
  ) {
    super(message)
    this.name = 'OrchestratorError'
  }
}

export interface TaskOrchestratorOptions {
  workerId?: string
  signal?: AbortSignal
  skipPlan?: boolean
}

export function hasPendingToolSteps(task: AgentTask): boolean {
  return task.history.some((step) => step.status === 'pending' && step.kind === 'tool')
}

export function needsTaskPlanning(task: AgentTask, skipPlan = false): boolean {
  if (skipPlan) return false
  if (task.status !== 'pending') return false
  if (hasPendingToolSteps(task)) return false
  // Small SketchUp edit on completed trunk: one branch micro-plan, then execute.
  if (isBranchOnlyEditMetadata(task.metadata)) return true
  // First plan only when history is empty. After reflection continue with no pending
  // tools, do NOT burn another planner LLM call (was a major token leak).
  if (task.history.length === 0) return true
  const last = task.metadata?.lastReflection
  if (last && typeof last === 'object' && !Array.isArray(last)) {
    const verdict = (last as { verdict?: unknown }).verdict
    if (verdict === 'replan' || verdict === 'continue') return true
    return false
  }
  // No reflection yet but history exists (e.g. continue unfinished) — skip fresh plan.
  return false
}

export function shouldRunTaskExecution(task: AgentTask): boolean {
  if (isTerminalTaskStatus(task.status) || task.status === 'paused') {
    return false
  }
  if (hasPendingToolSteps(task)) return true
  return task.status === 'retrying' || task.status === 'executing'
}

function assertTaskOrchestrable(task: AgentTask): void {
  if (isTerminalTaskStatus(task.status)) {
    throw new OrchestratorError('任务已结束', 'INVALID_STATE')
  }
  if (task.status === 'paused') {
    throw new OrchestratorError('任务已暂停，请先恢复', 'INVALID_STATE')
  }
}

function failTaskBudget(task: AgentTask): AgentTask {
  const failed = updateAgentTaskRecord(task.id, {
    status: 'failed',
    metadata: {
      ...task.metadata,
      orchestratorFailureReason: 'Token 预算已耗尽',
    },
  })
  emitTaskFinished(failed, 'failed')
  logStructured('task-runtime', 'error', `task orchestrator budget exhausted: ${task.id}`)
  return failed
}

export async function runTaskOrchestrator(
  input: unknown,
  options: TaskOrchestratorOptions = {},
): Promise<AgentTask> {
  const data = TaskRunInputSchema.parse(input)
  let task = getAgentTask(data.taskId)
  if (!task) {
    throw new OrchestratorError('任务不存在', 'NOT_FOUND')
  }

  task = repairTaskWorkspaceRecord(task)

  assertTaskOrchestrable(task)

  task = syncWorkflowCriteriaOntoTask(task)
  task = syncTaskTokenLimitFromAssistant(task)

  await prepareTaskToolRuntime(task)

  const workerId = options.workerId ?? data.workerId ?? `orchestrator-${task.id.slice(0, 8)}`
  const skipPlan = options.skipPlan ?? data.skipPlan ?? false

  logStructured('task-runtime', 'info', `task orchestrator started: ${task.id}`)

  // SketchUp assistants run a tool-calling agent loop: the model reads the request,
  // sees each full tool result and picks the next tool. No fixed plan, no plan rewriters.
  if (taskUsesSketchUpAgent(task)) {
    if (task.metadata?.agentLoop !== true) {
      task = updateAgentTaskRecord(task.id, { metadata: { ...task.metadata, agentLoop: true } })
    }
    try {
      return await runTaskAgentLoop(task.id, { workerId, signal: options.signal })
    } catch (error) {
      if (error instanceof TaskAgentLoopError) {
        throw new OrchestratorError(error.message, error.code === 'LOCK_HELD' ? 'INVALID_STATE' : 'INVALID_STATE')
      }
      throw error
    }
  }

  let loops = 0

  while (loops < TASK_MAX_ORCHESTRATOR_LOOPS) {
    loops += 1
    task = getAgentTask(task.id) ?? task

    if (task.status === 'paused' || task.status === 'cancelled') {
      return task
    }
    if (isTerminalTaskStatus(task.status)) {
      return task
    }

    if (isTaskBudgetExhausted(task.budget)) {
      return failTaskBudget(task)
    }

    if (needsTaskPlanning(task, skipPlan)) {
      task = await runTaskPlanner(
        { taskId: task.id, workerId, execute: false },
        { workerId, signal: options.signal },
      )
      continue
    }

    if (shouldRunTaskExecution(task)) {
      try {
        task = await runTaskExecutor(
          { taskId: task.id, workerId },
          // Reflect once after the pending tool batch finishes — not after every
          // step. Per-step reflection dominated SketchUp/CAD wall-clock time.
          { workerId, signal: options.signal, reflectAfterStep: true },
        )
      } catch (error) {
        task = getAgentTask(task.id) ?? task
        if (isTerminalTaskStatus(task.status)) {
          return task
        }
        if (error instanceof ExecutorError) {
          throw new OrchestratorError(error.message, 'INVALID_STATE')
        }
        throw error
      }
      continue
    }

    break
  }

  task = getAgentTask(task.id) ?? task

  if (loops >= TASK_MAX_ORCHESTRATOR_LOOPS && !isTerminalTaskStatus(task.status)) {
    throw new OrchestratorError('任务编排循环超过上限', 'LOOP_LIMIT')
  }

  logStructured('task-runtime', 'info', `task orchestrator finished: ${task.id} status=${task.status}`)
  return task
}
