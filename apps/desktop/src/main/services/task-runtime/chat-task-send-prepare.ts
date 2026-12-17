import {
  writeFloorplanConfirmation as writeFloorplanConfirmationFile,
} from './floorplan-artifacts'

import {
  isBranchOnlyEditMetadata,
  isSketchUpTrunkComplete,
  looksLikeContinueIntent,
  looksLikeSketchUpFullRebuild,
  looksLikeSketchUpIncrementalEdit,
  type AgentTask,
} from '@toolman/shared'

import {
  looksLikeSketchUpConfirmUtterance,
  looksLikeSketchUpFloorplanModelGoal,
  looksLikeSketchUpGoal,
} from './planner/plan-repair-goals'

import { appendBranchSuggestionSteps } from './branch-suggestions'
import { tryMatchSketchUpBranchEditMacro } from './branch-edit-macros'
import {
  compileSketchUpSlotFill,
  tryHeuristicSketchUpSlotFill,
} from './sketchup-intent-slots'
import { isTerminalTaskStatus } from './state-machine'
import {
  resolveTaskExecutorModelId,
  resolveTaskPlannerModelId,
} from './resolve-models'
import { getAgentTask, updateAgentTaskRecord } from './store'
import { resolveTaskToolWorkingDirectory } from './task-workspace.service'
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

function writeFloorplanConfirmation(task: AgentTask): void {
  let root = ''
  try {
    root = resolveTaskToolWorkingDirectory(task)
  } catch {
    root = task.workspaceRoot?.trim() || ''
  }
  if (!root) return
  writeFloorplanConfirmationFile(root)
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
  delete next.floorplanModelVisionReviewed
  delete next.lastGapKey
  delete next.completionGate
  delete next.agentNarration
  return next
}

/**
 * Keep completed SketchUp trunk; append macro steps or mark for branch micro-plan.
 */
function prepareSketchUpBranchOnlyEdit(task: AgentTask, userText: string): AgentTask {
  const goal = userText.trim()
  const macro = tryMatchSketchUpBranchEditMacro(goal)
  const slot = !macro ? tryHeuristicSketchUpSlotFill(goal) : null
  const slotOk = slot?.ok === true ? slot : null
  const appliedSteps = macro?.steps ?? (slotOk ? compileSketchUpSlotFill(slotOk.fill) : null)
  const appliedSummary = macro?.summary ?? (slotOk ? `槽位：${slotOk.fill.templateId}` : undefined)

  let next = updateAgentTaskRecord(task.id, {
    status: 'pending',
    goal,
    title: goal.slice(0, 80) || task.title,
    currentStepId: null,
    retryCount: 0,
    metadata: {
      ...clearRunFailureMetadata(task.metadata),
      // Always branch-only: never rewrite completed trunk into P1–P8.
      // Macro/slot hit → steps already appended; planner must skip LLM/template.
      branchOnlyEdit: true,
      branchMacroApplied: Boolean(appliedSteps?.length),
      branchMacroSummary: appliedSummary,
      branchMacroIntent: macro?.intent ?? slotOk?.fill.templateId,
    },
  })

  if (appliedSteps?.length) {
    next = appendBranchSuggestionSteps(next, appliedSteps)
  }
  return next
}

export function prepareTaskForChatSend(taskId: string, userText: string) {
  let task = getAgentTask(taskId)
  if (!task) {
    throw new Error('任务不存在')
  }

  task = syncWorkflowCriteriaOntoTask(task)
  task = syncTaskModelsFromAssistant(task.id, task.assistantId) ?? task

  const userGoal = userText.trim() || task.goal || task.title
  const isSketchUpConfirmation =
    looksLikeSketchUpConfirmUtterance(userText) &&
    (looksLikeSketchUpGoal(task.goal || '') || looksLikeSketchUpGoal(task.title || ''))
  const goal = isSketchUpConfirmation
    ? `${task.goal || task.title}\n用户已确认解析结果，继续执行落模。`
    : userGoal

  const isActiveRun =
    task.status === 'executing' ||
    task.status === 'reflecting' ||
    task.status === 'retrying'

  // Bare confirmation continues the existing recognition task. Keep its parse
  // evidence and force planning the confirmed modeling stage instead of treating
  // "确定" as a brand new one word task.
  if (isSketchUpConfirmation && !isActiveRun) {
    writeFloorplanConfirmation(task)
    const next = updateAgentTaskRecord(task.id, {
      status: 'pending',
      goal,
      title: (task.title || goal).slice(0, 80),
      currentStepId: null,
      retryCount: 0,
      metadata: {
        ...clearRunFailureMetadata(task.metadata),
        lastReflection: {
          verdict: 'replan',
          reason: '用户确认解析结果，继续落模',
          at: Date.now(),
        },
        awaitingFloorplanConfirm: false,
        floorplanConfirmed: true,
        branchOnlyEdit: undefined,
        branchMacroApplied: false,
        branchMacroSummary: undefined,
      },
    })
    return syncTaskModelsFromAssistant(next.id, next.assistantId) ?? next
  }

  // 「继续未完成步骤」must merge history — never wipe a failed/completed run.
  if (
    isTerminalTaskStatus(task.status) &&
    looksLikeContinueIntent(userText) &&
    task.history.length > 0
  ) {
    return prepareFailedTaskForRetry(task)
  }

  // Small SketchUp tweaks: keep completed history; append branch macros for agent-loop drain.
  if (
    isTerminalTaskStatus(task.status) &&
    task.history.length > 0 &&
    looksLikeSketchUpIncrementalEdit(userText) &&
    !looksLikeSketchUpFullRebuild(userText) &&
    isSketchUpTrunkComplete(task)
  ) {
    task = prepareSketchUpBranchOnlyEdit(task, userText)
    task = syncTaskModelsFromAssistant(task.id, task.assistantId) ?? task
    return syncWorkflowCriteriaOntoTask(task)
  }

  // Explicit branchOnlyEdit from attach (completed task reused) even if heuristic is soft.
  if (
    isTerminalTaskStatus(task.status) &&
    isBranchOnlyEditMetadata(task.metadata) &&
    isSketchUpTrunkComplete(task) &&
    !looksLikeSketchUpFullRebuild(userText)
  ) {
    task = prepareSketchUpBranchOnlyEdit(task, userText)
    task = syncTaskModelsFromAssistant(task.id, task.assistantId) ?? task
    return syncWorkflowCriteriaOntoTask(task)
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
    const floorplanModel = looksLikeSketchUpFloorplanModelGoal(goal)
    const macro = floorplanModel ? null : tryMatchSketchUpBranchEditMacro(goal)
    const slot = !macro && !floorplanModel ? tryHeuristicSketchUpSlotFill(goal) : null
    const slotOk = slot?.ok === true ? slot : null
    const appliedSteps = macro?.steps ?? (slotOk ? compileSketchUpSlotFill(slotOk.fill) : null)
    const appliedSummary = macro?.summary ?? (slotOk ? `槽位：${slotOk.fill.templateId}` : undefined)

    task = updateAgentTaskRecord(taskId, {
      status: 'pending',
      goal,
      title: goal.slice(0, 80) || task.title,
      history: [],
      retryCount: 0,
      currentStepId: null,
      metadata: {
        ...clearRunModelingMetadata(task.metadata),
        awaitingFloorplanConfirm: false,
        floorplanConfirmed: looksLikeSketchUpFloorplanModelGoal(goal),
        branchOnlyEdit: undefined,
        branchMacroApplied: Boolean(appliedSteps?.length),
        branchMacroSummary: appliedSummary,
        branchMacroIntent: macro?.intent ?? slotOk?.fill.templateId,
      },
    })
    if (looksLikeSketchUpFloorplanModelGoal(goal)) writeFloorplanConfirmation(task)
    clearTaskEventLog(task)
    if (appliedSteps?.length) {
      task = appendBranchSuggestionSteps(task, appliedSteps)
    }
    task = syncTaskModelsFromAssistant(task.id, task.assistantId) ?? task
    return syncWorkflowCriteriaOntoTask(task)
  }

  return task
}
