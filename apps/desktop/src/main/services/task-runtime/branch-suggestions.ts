import { randomUUID } from 'node:crypto'

import type { AgentTask, TaskPlanStep, TaskStepRecord } from '@toolman/shared'
import { resolveTaskStepLane } from '@toolman/shared'

import { describeIncompleteToolArgs, taskPlanToStepRecords } from './planner/plan-to-steps'
import { updateAgentTaskRecord } from './store'

/**
 * Append derived suggestion steps onto the branch lane so TaskStatusMenu can
 * show them and「继续未完成步骤」can re-run them later.
 */
export function appendBranchSuggestionSteps(
  task: AgentTask,
  steps: TaskPlanStep[],
): AgentTask {
  if (steps.length === 0) return task

  const plan = {
    goal: task.goal?.trim() || task.title,
    summary: 'branch suggestions',
    steps,
  }

  let records: TaskStepRecord[] = []
  try {
    records = taskPlanToStepRecords(plan, task, { lane: 'branch' })
  } catch {
    // Unsupported tool or incomplete args — still record titles so the user can see/retry later.
    // The steps run as one group, so a step that is fine on its own still waits for the others.
    const ownReasons = steps.map((step) => {
      try {
        taskPlanToStepRecords({ ...plan, steps: [step] }, task, { lane: 'branch' })
        return null
      } catch (error) {
        return error instanceof Error ? error.message : String(error)
      }
    })
    const blockers = steps.filter((_, index) => ownReasons[index]).map((step) => step.title)
    records = steps.map((step, index) => ({
      id: randomUUID(),
      kind: step.kind === 'tool' ? ('custom' as const) : step.kind,
      title: step.title,
      status: 'pending' as const,
      lane: 'branch' as const,
      input: {
        description: step.description ?? '衍生建议（需补全参数后再执行）',
        plannedKind: step.kind,
        tool: step.tool,
        blockedReason:
          ownReasons[index] ?? `本步骤本身没问题，但同组的「${blockers.join('、')}」无法执行，整组未执行`,
      },
      retryCount: 0,
    }))
  }

  // Drop records that still cannot run as tools; keep them as skipped notes.
  records = records.map((step) => {
    if (step.kind !== 'tool' || !step.input || typeof step.input !== 'object') return step
    const toolName = typeof step.input.toolName === 'string' ? step.input.toolName : ''
    const argsJson = typeof step.input.argsJson === 'string' ? step.input.argsJson : '{}'
    const incomplete = describeIncompleteToolArgs(toolName, argsJson)
    if (!incomplete) return step
    return {
      ...step,
      kind: 'custom' as const,
      status: 'pending' as const,
      error: undefined,
      input: {
        description: `${incomplete}；可在任务状态中继续未完成步骤（需先补全参数）`,
        plannedTool: toolName,
        plannedArgsJson: argsJson,
      },
    }
  })

  // A blocked suggestion (custom placeholder for a tool step) is replaced by a fresh
  // record with the same title; anything else with that title is kept and not duplicated.
  const isBlockedPlaceholder = (step: TaskStepRecord) =>
    step.kind === 'custom' && step.status === 'pending' && step.input?.plannedKind === 'tool'
  const freshTitles = new Set(records.map((step) => step.title.trim()))
  const history = task.history.filter(
    (step) =>
      !(
        resolveTaskStepLane(step) === 'branch' &&
        isBlockedPlaceholder(step) &&
        freshTitles.has(step.title.trim())
      ),
  )
  const existingTitles = new Set(
    history
      .filter((step) => resolveTaskStepLane(step) === 'branch')
      .map((step) => step.title.trim()),
  )
  const fresh = records.filter((step) => !existingTitles.has(step.title.trim()))
  if (fresh.length === 0 && history.length === task.history.length) return task

  return updateAgentTaskRecord(task.id, {
    history: [...history, ...fresh],
    metadata: {
      ...task.metadata,
      branchSuggestionCount:
        (typeof task.metadata?.branchSuggestionCount === 'number'
          ? task.metadata.branchSuggestionCount
          : 0) + fresh.length,
      lastBranchSuggestionAt: Date.now(),
    },
  })
}
