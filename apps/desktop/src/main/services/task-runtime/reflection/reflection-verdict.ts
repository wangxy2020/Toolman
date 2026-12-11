import {
  normalizeReflectionVerdict,
  type AgentTask,
  type TaskReflectionResult,
} from '@toolman/shared'

import { appendBranchSuggestionSteps } from '../branch-suggestions'
import { taskPlanToStepRecords } from '../planner/plan-to-steps'
import { ensureExecutableTaskPlan } from '../planner/plan-repair'
import { planHasSketchUpPhaseMarkers } from '../planner/plan-repair-sketchup'
import {
  replaceTaskPendingSteps,
  updateAgentTaskRecord,
} from '../store'
import { emitTaskFinished } from '../task-event.service'
import { validateTaskPassEvidence } from './reflection-evidence'

export function applyReflectionTokenUsage(
  task: AgentTask,
  usage?: { prompt?: number; completion?: number; total?: number },
): AgentTask {
  if (!usage) return task
  const reflectionTokens = usage.total ?? (usage.prompt ?? 0) + (usage.completion ?? 0)
  if (reflectionTokens <= 0) return task

  return updateAgentTaskRecord(task.id, {
    budget: {
      ...task.budget,
      used: {
        ...task.budget.used,
        reflection: task.budget.used.reflection + reflectionTokens,
        total: task.budget.used.total + reflectionTokens,
      },
    },
  })
}

function hasPendingExecutableWork(task: AgentTask): boolean {
  return task.history.some((step) => step.status === 'pending' && step.kind === 'tool')
}

export function applyReflectionVerdict(
  task: AgentTask,
  reflection: TaskReflectionResult,
  verdict: ReturnType<typeof normalizeReflectionVerdict>,
): AgentTask {
  const metadata = {
    ...task.metadata,
    lastReflection: {
      verdict: reflection.verdict,
      reason: reflection.reason,
      summary: reflection.summary,
      at: Date.now(),
    },
  }

  if (verdict === 'fail') {
    const failed = updateAgentTaskRecord(task.id, {
      status: 'failed',
      metadata,
    })
    emitTaskFinished(failed, 'failed')
    return failed
  }

  if (verdict === 'replan') {
    const nextSteps = reflection.nextSteps ?? []
    if (nextSteps.length === 0) {
      return updateAgentTaskRecord(task.id, {
        status: 'pending',
        metadata,
      })
    }
    const rawPlan = { goal: task.goal ?? task.title, steps: nextSteps }
    const repaired = ensureExecutableTaskPlan(rawPlan, task)
    const rawWasPhased = planHasSketchUpPhaseMarkers(rawPlan)
    const repairedIsPhased = planHasSketchUpPhaseMarkers(repaired)
    // Short suggestion follow-ups stay on the branch lane. Do not promote a
    // SketchUp template rewrite of those suggestions into a new trunk wave.
    const forcedTrunkRewrite =
      !rawWasPhased && repairedIsPhased && nextSteps.length <= 3 && repaired.steps.length >= 5
    const lane =
      rawWasPhased || (repairedIsPhased && nextSteps.length >= 5 && !forcedTrunkRewrite)
        ? ('trunk' as const)
        : ('branch' as const)
    if (lane === 'branch' || forcedTrunkRewrite) {
      const withBranch = appendBranchSuggestionSteps(
        updateAgentTaskRecord(task.id, { metadata }),
        nextSteps,
      )
      return updateAgentTaskRecord(withBranch.id, {
        status: 'pending',
        metadata: withBranch.metadata,
      })
    }

    const withSteps = replaceTaskPendingSteps(
      task.id,
      taskPlanToStepRecords(repaired, task, { lane: 'trunk' }),
    )
    return updateAgentTaskRecord(withSteps.id, {
      status: 'pending',
      metadata,
    })
  }

  if (reflection.verdict === 'continue') {
    // With remaining tools, stay executing so UI does not flash "待规划".
    // With none left, return to pending so the orchestrator can replan.
    return updateAgentTaskRecord(task.id, {
      status: hasPendingExecutableWork(task) ? 'executing' : 'pending',
      metadata,
    })
  }

  if (verdict === 'pass' && !hasPendingExecutableWork(task)) {
    // Persist follow-up suggestions from reflection onto the branch lane for later continue.
    let nextTask = updateAgentTaskRecord(task.id, {
      status: 'completed',
      currentStepId: null,
      metadata,
    })
    const followUps = reflection.nextSteps ?? []
    if (followUps.length > 0) {
      nextTask = appendBranchSuggestionSteps(nextTask, followUps)
      nextTask = updateAgentTaskRecord(nextTask.id, {
        status: 'completed',
        currentStepId: null,
      })
    }
    emitTaskFinished(nextTask, 'completed')
    return nextTask
  }

  return updateAgentTaskRecord(task.id, {
    status: 'pending',
    metadata,
  })
}

export function buildReflectionParseFallback(task: AgentTask, reason: string): TaskReflectionResult {
  const pending = task.history.some((step) => step.status === 'pending' && step.kind === 'tool')
  if (pending) {
    return {
      verdict: 'continue',
      reason,
      summary: '反思结果不完整，继续执行剩余步骤。',
    }
  }

  const evidence = validateTaskPassEvidence(task)
  if (evidence.ok) {
    return {
      verdict: 'pass',
      reason,
      summary: '反思结果不完整，但工具步骤已有可验证产出。',
    }
  }

  return {
    verdict: 'fail',
    reason: evidence.reason,
    summary: `反思结果不完整，且缺少可验证产出：${evidence.reason}`,
  }
}
