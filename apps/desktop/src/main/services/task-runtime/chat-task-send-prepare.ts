import { looksLikeContinueIntent, type AgentTask } from '@toolman/shared'

import { readAgentUserTurns, taskUsesSketchUpAgent } from './agent-loop/agent-route'
import { isTerminalTaskStatus } from './state-machine'
import {
  resolveTaskExecutorModelId,
  resolveTaskPlannerModelId,
} from './resolve-models'
import { getAgentTask, updateAgentTaskRecord } from './store'
import { clearTaskEventLog } from './task-event-log'
import { prepareFailedTaskForRetry } from './task-queue/task-resume.service'
import { syncWorkflowCriteriaOntoTask } from './workflow-task-criteria'

/** Pull latest planner/executor models from the assistant so settings changes apply on reuse. */
function syncTaskModelsFromAssistant(taskId: string, assistantId: string | undefined) {
  if (!assistantId) return getAgentTask(taskId)
  const plannerModelId = resolveTaskPlannerModelId({ assistantId })
  const executorModelId = resolveTaskExecutorModelId({ assistantId })
  return updateAgentTaskRecord(taskId, {
    plannerModelId: plannerModelId ?? null,
    executorModelId: executorModelId ?? null,
  })
}

function clearRunFailureMetadata(metadata: Record<string, unknown> | undefined) {
  const next = { ...(metadata ?? {}) }
  delete next.lastReflection
  delete next.executorFailureReason
  delete next.stageGateFailureReason
  delete next.orchestratorFailureReason
  return next
}

/** A wiped history is a new run: modeling counters from the previous run must not block it. */
function clearRunModelingMetadata(metadata: Record<string, unknown> | undefined) {
  const next = clearRunFailureMetadata(metadata)
  delete next.modelPipelineAttempts
  delete next.floorplanGeometryReady
  delete next.floorplanWorkMemory
  delete next.floorplanVisionReviewed
  delete next.lastGapKey
  delete next.completionGate
  delete next.agentNarration
  return next
}

/** Per-turn outcome only; what the scene and workspace hold stays. */
function clearTurnMetadata(metadata: Record<string, unknown> | undefined) {
  const next = clearRunFailureMetadata(metadata)
  delete next.modelPipelineAttempts
  delete next.lastGapKey
  delete next.completionGate
  delete next.agentNarration
  delete next.finishOverride
  delete next.floorplanConfirmation
  next.awaitingFloorplanConfirm = false
  return next
}

const MAX_KEPT_TURNS = 12

/**
 * A SketchUp agent task is a conversation: each message is the next user turn.
 * History stays so the model sees what was built; it decides what the new words ask for.
 */
function startAgentTurn(task: AgentTask, userText: string): AgentTask {
  const text = userText.trim()
  const isActiveRun = task.status === 'executing' || task.status === 'reflecting' || task.status === 'retrying'
  if (!text || isActiveRun) return task

  const freshTask =
    task.status === 'pending' &&
    task.history.length === 0 &&
    !Array.isArray(task.metadata?.userTurns) &&
    (task.goal?.trim() || task.title).trim() === text
  const history = task.history.map((step) =>
    step.status === 'pending' || step.status === 'running'
      ? { ...step, status: 'skipped' as const, error: '新一轮对话开始，未执行', finishedAt: Date.now() }
      : step,
  )
  const priorTurns = freshTask ? [] : readAgentUserTurns(task)
  const turns = [...priorTurns, { text, historyStart: history.length }].slice(-MAX_KEPT_TURNS)

  const next = updateAgentTaskRecord(task.id, {
    status: 'pending',
    goal: text,
    title: task.title || text.slice(0, 80),
    // A summary from the previous turn must not come back as this turn's reply.
    notes: null,
    history,
    retryCount: 0,
    currentStepId: null,
    metadata: {
      ...clearTurnMetadata(task.metadata),
      agentLoop: true,
      userTurns: turns,
      turnHistoryStart: history.length,
      turnStartedAt: Date.now(),
      turnTokenBaseline: task.budget.used.total,
    },
  })
  if (!freshTask) clearTaskEventLog(next)
  return next
}

export function prepareTaskForChatSend(taskId: string, userText: string) {
  let task = getAgentTask(taskId)
  if (!task) {
    throw new Error('任务不存在')
  }

  task = syncWorkflowCriteriaOntoTask(task)
  task = syncTaskModelsFromAssistant(task.id, task.assistantId) ?? task

  if (taskUsesSketchUpAgent(task)) {
    return syncWorkflowCriteriaOntoTask(startAgentTurn(task, userText))
  }

  const goal = userText.trim() || task.goal || task.title
  const isActiveRun =
    task.status === 'executing' ||
    task.status === 'reflecting' ||
    task.status === 'retrying'

  // 「继续未完成步骤」must merge history — never wipe a failed/completed run.
  if (
    isTerminalTaskStatus(task.status) &&
    looksLikeContinueIntent(userText) &&
    task.history.length > 0
  ) {
    return prepareFailedTaskForRetry(task)
  }

  // A pending task where nothing ran yet (e.g. its steps could not become tool calls)
  // must be rebuilt on resend; otherwise the same dead steps come back every time.
  const nothingRanYet =
    task.status === 'pending' &&
    !task.history.some((step) => step.status !== 'pending' && step.status !== 'skipped')

  const shouldResetForNewGoal =
    isTerminalTaskStatus(task.status) ||
    nothingRanYet ||
    (goal && goal !== task.goal && !isActiveRun)

  if (shouldResetForNewGoal) {
    task = updateAgentTaskRecord(taskId, {
      status: 'pending',
      goal,
      title: goal.slice(0, 80) || task.title,
      history: [],
      // A planner summary from the old run would come back as the next reply.
      notes: null,
      retryCount: 0,
      currentStepId: null,
      metadata: clearRunModelingMetadata(task.metadata),
    })
    clearTaskEventLog(task)
    task = syncTaskModelsFromAssistant(task.id, task.assistantId) ?? task
    return syncWorkflowCriteriaOntoTask(task)
  }

  return task
}
