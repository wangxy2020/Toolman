import type { AgentTask, TaskPlan, TaskStepRecord } from '@toolman/shared'
import {
  dedupeSketchUpHistory,
  normalizeSketchUpStepKey,
  resolveTaskStepLane,
} from '@toolman/shared'

import { describeIncompleteToolArgs, taskPlanToStepRecords } from './planner/plan-to-steps'
import { looksLikeMcpSoftToolFailure } from './soft-tool-failure'

export { dedupeSketchUpHistory, normalizeSketchUpStepKey }

function stepOutputText(step: TaskStepRecord): string {
  const output = step.output
  if (typeof output === 'string') return output
  if (output && typeof output === 'object' && 'text' in output) {
    const text = (output as { text?: unknown }).text
    if (typeof text === 'string') return text
  }
  if (output != null) {
    try {
      return JSON.stringify(output)
    } catch {
      return ''
    }
  }
  return ''
}

/** Import/execute/organize soft-fail prose must not count as completed trunk work. */
export function wasSketchUpCadPipelineStepEffective(step: TaskStepRecord): boolean {
  const toolName = typeof step.input?.toolName === 'string' ? step.input.toolName : ''
  const isPipeline =
    /import_source_pipeline|import_floorplan_to_model|execute_project_model|organize_project_entities/i.test(
      toolName,
    ) ||
    normalizeSketchUpStepKey(step.title) === 'organize'
  if (!isPipeline) return true
  const text = stepOutputText(step)
  if (!text.trim()) return false
  if (looksLikeMcpSoftToolFailure(text)) return false
  if (/import_source_pipeline|import_floorplan_to_model/i.test(toolName)) {
    return /"status"\s*:\s*"imported"|imported|design_model|import_id/i.test(text)
  }
  if (/execute_project_model/i.test(toolName)) {
    if (looksLikeMcpSoftToolFailure(text)) return false
    if (/File not found|No design_model/i.test(text)) return false
    // Require explicit success — geometry_qa_failed / cleanup_failed etc. are soft failures.
    return /"status"\s*:\s*"success"/i.test(text)
  }
  return wasSketchUpOrganizeEffective(step)
}

/** Only reuse organize when a prior run actually executed grouping batches. */
export function wasSketchUpOrganizeEffective(step: TaskStepRecord): boolean {
  if (normalizeSketchUpStepKey(step.title) !== 'organize') return true
  const text = stepOutputText(step)
  if (!text.trim()) return false
  if (looksLikeMcpSoftToolFailure(text)) return false
  try {
    // Stored results may be compacted: a pointer line follows the JSON and long fields are dropped.
    const parsed = JSON.parse(text.split('\n…')[0]!) as {
      status?: string
      executed_batches?: number
      organization?: { leaf_count?: number }
    }
    if (parsed.status === 'success' || parsed.status === 'partial') {
      return (parsed.executed_batches ?? 0) > 0 || (parsed.organization?.leaf_count ?? 0) > 0
    }
    return false
  } catch {
    return /"status"\s*:\s*"success"/i.test(text) && /executed_batches/i.test(text)
  }
}

/** Demote false-completed CAD pipeline steps so retry re-runs import→execute. */
export function demoteIneffectiveSketchUpCompletedSteps(
  history: TaskStepRecord[],
): TaskStepRecord[] {
  return history.map((step) => {
    if (step.kind !== 'tool' || step.status !== 'completed') return step
    if (wasSketchUpCadPipelineStepEffective(step)) return step
    return {
      ...step,
      status: 'pending' as const,
      error: undefined,
      output: undefined,
      startedAt: undefined,
      finishedAt: undefined,
      retryCount: 0,
    }
  })
}

function toolNameOf(step: TaskStepRecord): string {
  return typeof step.input?.toolName === 'string' ? step.input.toolName : ''
}

function argsJsonOf(step: TaskStepRecord): string {
  return typeof step.input?.argsJson === 'string' ? step.input.argsJson : '{}'
}

/** Reopen failed/running branch work; skip steps that can never succeed with empty args. */
export function preserveBranchStepsOnContinue(priorHistory: TaskStepRecord[]): TaskStepRecord[] {
  const out: TaskStepRecord[] = []
  for (const step of priorHistory) {
    if (resolveTaskStepLane(step) !== 'branch') continue
    if (step.status === 'completed' || step.status === 'skipped') {
      out.push(step)
      continue
    }
    const incomplete = describeIncompleteToolArgs(toolNameOf(step), argsJsonOf(step))
    if (incomplete) {
      out.push({
        ...step,
        status: 'skipped',
        error: `参数不完整已跳过：${incomplete}`,
        finishedAt: Date.now(),
      })
      continue
    }
    if (step.status === 'failed' || step.status === 'running' || step.status === 'pending') {
      out.push({
        ...step,
        status: 'pending',
        error: undefined,
        startedAt: undefined,
        finishedAt: undefined,
        retryCount: 0,
      })
    }
  }
  return out
}

/**
 * Replace bloated trunk history with one clean phased run, while keeping branch steps.
 */
export function mergeSketchUpPhasedHistory(
  task: AgentTask,
  phased: TaskPlan,
  priorHistory: TaskStepRecord[],
): TaskStepRecord[] {
  const completedByKey = new Map<string, TaskStepRecord>()
  for (const step of priorHistory) {
    if (step.kind !== 'tool' || step.status !== 'completed') continue
    if (resolveTaskStepLane(step) === 'branch') continue
    if (!wasSketchUpOrganizeEffective(step)) continue
    if (!wasSketchUpCadPipelineStepEffective(step)) continue
    completedByKey.set(normalizeSketchUpStepKey(step.title), step)
  }

  // Avoid assistant tool-list DB lookup during continue merge.
  void task
  const next = taskPlanToStepRecords(phased, undefined, { lane: 'trunk' })
  const trunk = next.map((step) => {
    const prev = completedByKey.get(normalizeSketchUpStepKey(step.title))
    if (!prev) return step
    return {
      ...step,
      status: 'completed' as const,
      output: prev.output,
      error: undefined,
      startedAt: prev.startedAt,
      finishedAt: prev.finishedAt ?? Date.now(),
      retryCount: 0,
    }
  })

  const branches = preserveBranchStepsOnContinue(priorHistory)
  return [...dedupeSketchUpHistory(trunk), ...branches]
}
