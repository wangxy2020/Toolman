import { randomUUID } from 'node:crypto'

import {
  type AgentTask,
  type LegacyAgentTaskStatus,
  type TaskStatus,
  type TaskStepRecord,
  dedupeSketchUpHistory,
  legacyTaskStatusToTaskStatus,
  normalizeSketchUpStepKey,
  resolveTaskStepLane,
  taskStatusToLegacyStatus,
} from '@toolman/shared'
import { AgentTaskRepository } from '@toolman/db'

import { getDatabase } from '../../bootstrap/database'
import { getAssistantRow } from '../assistant.service'
import { syncTaskSnapshotFromDb } from './snapshot'
import { wasSketchUpOrganizeEffective } from './sketchup-history-merge'
import { buildTaskWorkspacePatch } from './task-workspace.service'

export function finalizeTaskWorkspace(
  task: AgentTask,
  options?: {
    explicitWorkspaceRoot?: string
    assistantId?: string
  },
): AgentTask {
  const patch = buildTaskWorkspacePatch(task, options)
  if (!patch) {
    return task
  }
  return updateAgentTaskRecord(task.id, {
    workspaceRoot: patch.workspaceRoot,
    metadata: patch.metadata,
  })
}

export function repairTaskWorkspaceRecord(task: AgentTask): AgentTask {
  return finalizeTaskWorkspace(task, {
    explicitWorkspaceRoot: task.workspaceRoot,
    assistantId: task.assistantId,
  })
}

export type { AgentTask, TaskStatus, LegacyAgentTaskStatus }

/** @deprecated Use AgentTask from @toolman/shared */
export interface LegacyAgentTaskListItem {
  id: string
  title: string
  status: LegacyAgentTaskStatus
  notes?: string
  createdAt: number
  updatedAt: number
}

export function getRepo(): AgentTaskRepository {
  return new AgentTaskRepository(getDatabase())
}

function toLegacyItem(task: AgentTask): LegacyAgentTaskListItem {
  return {
    id: task.id,
    title: task.title,
    status: taskStatusToLegacyStatus(task.status),
    notes: task.notes,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
  }
}

export function getAgentTask(taskId: string): AgentTask | null {
  return getRepo().getById(taskId)
}

export function listAgentTasksByAssistant(assistantId: string, limit = 100): AgentTask[] {
  return getRepo().listByAssistant(assistantId, limit)
}

export function listAgentTasksByWorkspace(workspaceId: string, limit = 100): AgentTask[] {
  return getRepo().listByWorkspace(workspaceId, limit)
}

export function listAgentTasksBySession(sessionId: string, limit = 50): AgentTask[] {
  return getRepo().listBySession(sessionId, limit)
}

export interface CreateAgentTaskRuntimeInput {
  workspaceId: string
  assistantId?: string
  sessionId?: string
  title: string
  goal?: string
  plannerModelId?: string
  executorModelId?: string
  workspaceRoot?: string
  notes?: string
  budget?: import('@toolman/shared').TaskTokenBudget
}

export function createAgentTaskRecord(input: CreateAgentTaskRuntimeInput): AgentTask {
  const title = input.title.trim()
  if (!title) {
    throw new Error('任务标题不能为空')
  }

  const task = getRepo().create({
    workspaceId: input.workspaceId,
    assistantId: input.assistantId,
    sessionId: input.sessionId,
    title,
    goal: input.goal,
    plannerModelId: input.plannerModelId,
    executorModelId: input.executorModelId,
    workspaceRoot: input.workspaceRoot,
    notes: input.notes,
    budget: input.budget,
  })

  const finalized = finalizeTaskWorkspace(task, {
    explicitWorkspaceRoot: input.workspaceRoot,
    assistantId: input.assistantId,
  })
  syncTaskSnapshotFromDb(finalized)
  return finalized
}

export function updateAgentTaskRecord(
  taskId: string,
  patch: Parameters<AgentTaskRepository['update']>[1],
): AgentTask {
  const task = getRepo().update(taskId, patch)
  syncTaskSnapshotFromDb(task)
  return task
}

export function cancelAgentTask(taskId: string): AgentTask | null {
  const existing = getRepo().getById(taskId)
  if (!existing) return null
  const task = getRepo().update(taskId, { status: 'cancelled' })
  getRepo().releaseGlobalLock(taskId)
  syncTaskSnapshotFromDb(task)
  return task
}

export function releaseAgentTaskLock(taskId: string): void {
  getRepo().releaseGlobalLock(taskId)
}

export function getGlobalAgentTaskLock(): { taskId: string; workerId: string; acquiredAt: number } | null {
  return getRepo().getGlobalLock()
}

export function tryAcquireAgentTaskLock(taskId: string, workerId: string): boolean {
  return getRepo().tryAcquireGlobalLock(taskId, workerId)
}

export function appendTaskToolSteps(
  taskId: string,
  steps: Array<{
    toolName: string
    argsJson: string
    toolCallId?: string
    title?: string
  }>,
): AgentTask {
  const task = getAgentTask(taskId)
  if (!task) {
    throw new Error('任务不存在')
  }

  if (steps.length === 0) {
    return task
  }

  const newSteps: TaskStepRecord[] = steps.map((step) => ({
    id: randomUUID(),
    kind: 'tool',
    title: step.title?.trim() || step.toolName,
    status: 'pending',
    lane: 'branch' as const,
    input: {
      toolName: step.toolName,
      argsJson: step.argsJson,
      toolCallId: step.toolCallId,
    },
    retryCount: 0,
  }))

  return updateAgentTaskRecord(taskId, {
    history: [...task.history, ...newSteps],
  })
}

function trunkMetadataPatch(
  task: AgentTask,
  trunkSteps: TaskStepRecord[],
): Record<string, unknown> {
  const prevVersion =
    typeof task.metadata?.trunkPlanVersion === 'number' ? task.metadata.trunkPlanVersion : 0
  return {
    ...task.metadata,
    trunkPlanVersion: prevVersion + 1,
    trunkStepIds: trunkSteps.map((step) => step.id),
    trunkTitles: trunkSteps.map((step) => step.title),
  }
}

function looksLikeSketchUpHistory(task: AgentTask, steps: TaskStepRecord[]): boolean {
  const goal = task.goal?.trim() || task.title
  if (/sketchup|\bsu\b|建模|平面图|户型|落模|门窗|吊顶/i.test(goal)) return true
  const sample = [...task.history, ...steps]
  return sample.some((step) =>
    /P[1-8]\b|桥接检查|三级分组|场景验收|截图存档|导入\s*design_model/i.test(step.title),
  )
}

/**
 * Replace pending plan steps.
 * - Trunk waves (SketchUp P1–P8): merge into one trunk checklist; keep branch history.
 * - Branch waves (suggestions): append after preserving non-pending work.
 */
export function replaceTaskPendingSteps(taskId: string, steps: TaskStepRecord[]): AgentTask {
  const task = getAgentTask(taskId)
  if (!task) {
    throw new Error('任务不存在')
  }

  const incomingTrunk = steps.filter((step) => resolveTaskStepLane(step) === 'trunk')
  const incomingBranch = steps.filter((step) => resolveTaskStepLane(step) === 'branch')
  const isTrunkWave =
    incomingTrunk.length > 0 && incomingTrunk.length >= incomingBranch.length

  if (
    isTrunkWave &&
    looksLikeSketchUpHistory(task, steps) &&
    steps.some((step) => step.kind === 'tool')
  ) {
    const completedByKey = new Map<string, TaskStepRecord>()
    for (const step of task.history) {
      if (step.kind !== 'tool' || step.status !== 'completed') continue
      if (resolveTaskStepLane(step) === 'branch') continue
      if (!wasSketchUpOrganizeEffective(step)) continue
      completedByKey.set(step.trunkKey || normalizeSketchUpStepKey(step.title), step)
    }
    const mergedTrunk = steps.map((step) => {
      const tagged =
        step.lane === 'trunk'
          ? step
          : {
              ...step,
              lane: 'trunk' as const,
              trunkKey: step.trunkKey || normalizeSketchUpStepKey(step.title),
            }
      if (tagged.kind !== 'tool' || tagged.status !== 'pending') return tagged
      const prev = completedByKey.get(tagged.trunkKey || normalizeSketchUpStepKey(tagged.title))
      if (!prev) return tagged
      return {
        ...tagged,
        status: 'completed' as const,
        output: prev.output,
        error: undefined,
        startedAt: prev.startedAt,
        finishedAt: prev.finishedAt ?? Date.now(),
        retryCount: 0,
      }
    })
    const preservedBranches = task.history.filter(
      (step) => resolveTaskStepLane(step) === 'branch' && step.status !== 'pending',
    )
    const trunkHistory = dedupeSketchUpHistory(mergedTrunk)
    return updateAgentTaskRecord(taskId, {
      history: [...trunkHistory, ...preservedBranches],
      metadata: trunkMetadataPatch(task, trunkHistory),
    })
  }

  // Branch / generic: keep completed+running history, drop old pending, append new steps.
  const preserved = task.history.filter((step) => step.status !== 'pending')
  const taggedSteps = steps.map((step) =>
    step.lane
      ? step
      : {
          ...step,
          lane: 'branch' as const,
        },
  )
  return updateAgentTaskRecord(taskId, {
    history: [...preserved, ...taggedSteps],
  })
}

// ---------------------------------------------------------------------------
// Legacy adapter (agent_task_* tools)
// ---------------------------------------------------------------------------

export function listAgentTasks(assistantId: string): LegacyAgentTaskListItem[] {
  return listAgentTasksByAssistant(assistantId).map(toLegacyItem)
}

export function createAgentTask(
  assistantId: string,
  title: string,
  notes?: string,
): LegacyAgentTaskListItem {
  const assistant = getAssistantRow(assistantId)
  if (!assistant) {
    throw new Error('智能体不存在')
  }

  const task = createAgentTaskRecord({
    workspaceId: assistant.workspaceId,
    assistantId,
    title,
    notes,
    executorModelId: assistant.modelId,
  })
  return toLegacyItem(task)
}

export function updateAgentTask(
  assistantId: string,
  taskId: string,
  patch: Partial<Pick<LegacyAgentTaskListItem, 'title' | 'status' | 'notes'>>,
): LegacyAgentTaskListItem {
  const existing = getRepo().getById(taskId)
  if (!existing || existing.assistantId !== assistantId) {
    throw new Error('任务不存在')
  }

  const task = updateAgentTaskRecord(taskId, {
    title: patch.title,
    notes: patch.notes,
    status: patch.status ? legacyTaskStatusToTaskStatus(patch.status) : undefined,
  })
  return toLegacyItem(task)
}

export function formatAgentTasks(assistantId: string): string {
  const tasks = listAgentTasks(assistantId)
  if (tasks.length === 0) return '当前没有任务。'

  return tasks
    .slice(0, 20)
    .map(
      (task) =>
        `- [${task.status}] ${task.title} (id: ${task.id})${task.notes ? ` — ${task.notes}` : ''}`,
    )
    .join('\n')
}

