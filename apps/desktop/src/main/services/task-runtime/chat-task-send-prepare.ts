import {
  isBranchOnlyEditMetadata,
  isSketchUpTrunkComplete,
  looksLikeContinueIntent,
  looksLikeSketchUpFullRebuild,
  looksLikeSketchUpIncrementalEdit,
  type AgentTask,
} from '@toolman/shared'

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

  // Small SketchUp tweaks: keep P1–P8 trunk, only plan branch steps.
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

  const shouldResetForNewGoal =
    isTerminalTaskStatus(task.status) || (goal && goal !== task.goal && !isActiveRun)

  if (shouldResetForNewGoal) {
    const macro = tryMatchSketchUpBranchEditMacro(goal)
    const slot = !macro ? tryHeuristicSketchUpSlotFill(goal) : null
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
        ...clearRunFailureMetadata(task.metadata),
        branchOnlyEdit: undefined,
        branchMacroApplied: Boolean(appliedSteps?.length),
        branchMacroSummary: appliedSummary,
        branchMacroIntent: macro?.intent ?? slotOk?.fill.templateId,
      },
    })
    clearTaskEventLog(task)
    if (appliedSteps?.length) {
      task = appendBranchSuggestionSteps(task, appliedSteps)
    }
    task = syncTaskModelsFromAssistant(task.id, task.assistantId) ?? task
    return syncWorkflowCriteriaOntoTask(task)
  }

  return task
}
