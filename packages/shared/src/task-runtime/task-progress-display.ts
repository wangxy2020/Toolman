import type { AgentTask, TaskStepLane, TaskStepRecord } from './types.js'

/** Collapse legacy/new SketchUp step titles onto stable keys for dedupe/merge. */
export function normalizeSketchUpStepKey(title: string): string {
  const text = title.trim()
  if (/桥接/.test(text)) return 'bridge'
  if (/图纸盘点|列出工作区/.test(text)) return 'inventory'
  if (/导入\s*design_model|导入 design_model/.test(text)) return 'import'
  // Organize titles often mention 落模后; classify them before execute so
  // dedupe does not drop execute_project_model.
  if (/整理|组织|分组|三级群组|organize|Outliner/i.test(text) && !/验收/.test(text)) {
    return 'organize'
  }
  if (/落模|快速空间|矩形房间壳/.test(text) && !/验收/.test(text)) return 'execute'
  if (/截图|capture/i.test(text)) return 'capture'
  if (/验收|场景/.test(text)) return 'scene'
  if (/软装/.test(text)) return 'fitout'
  return text
}

export function looksLikeSketchUpPhaseTitle(title: string): boolean {
  const key = normalizeSketchUpStepKey(title)
  return (
    key !== title.trim() ||
    /P[0-8][a-zA-Z]?\b|桥接检查|三级分组|场景验收|截图存档|导入\s*design_model/i.test(title)
  )
}

function looksLikeSketchUpProgress(goal: string, history: TaskStepRecord[]): boolean {
  if (/sketchup|\bsu\b|建模|平面图|户型|落模|门窗|吊顶/i.test(goal)) return true
  return history.some((step) => looksLikeSketchUpPhaseTitle(step.title))
}

/**
 * Resolve trunk vs branch. Explicit `lane` wins; legacy SketchUp phase titles → trunk.
 */
export function resolveTaskStepLane(step: TaskStepRecord): TaskStepLane {
  if (step.lane === 'trunk' || step.lane === 'branch') return step.lane
  if (looksLikeSketchUpPhaseTitle(step.title)) return 'trunk'
  return 'branch'
}

/** Keep last occurrence per normalized title key (preserves relative first-seen order). */
export function dedupeSketchUpHistory(history: TaskStepRecord[]): TaskStepRecord[] {
  const latest = new Map<string, TaskStepRecord>()
  const order: string[] = []
  for (const step of history) {
    if (step.kind !== 'tool') {
      order.push(`__raw__:${step.id}`)
      latest.set(`__raw__:${step.id}`, step)
      continue
    }
    const key = step.trunkKey || normalizeSketchUpStepKey(step.title)
    if (!latest.has(key)) order.push(key)
    latest.set(key, step)
  }
  return order.map((key) => latest.get(key)!).filter(Boolean)
}

/** Collapse exact-title repeats (generic replan cycles). */
export function dedupeToolStepsByTitle(history: TaskStepRecord[]): TaskStepRecord[] {
  const latest = new Map<string, TaskStepRecord>()
  const order: string[] = []
  for (const step of history) {
    if (step.kind !== 'tool') {
      order.push(`__raw__:${step.id}`)
      latest.set(`__raw__:${step.id}`, step)
      continue
    }
    const key = step.title.trim()
    if (!latest.has(key)) order.push(key)
    latest.set(key, step)
  }
  return order.map((key) => latest.get(key)!).filter(Boolean)
}

function collapseToolSteps(
  goal: string,
  history: TaskStepRecord[],
): TaskStepRecord[] {
  const collapsed = looksLikeSketchUpProgress(goal, history)
    ? dedupeSketchUpHistory(history)
    : dedupeToolStepsByTitle(history)
  return collapsed.filter((step) => step.kind === 'tool')
}

/**
 * Checklist for TaskStatusMenu / progress UI: one row per logical step,
 * not every replan cycle copy in task.history.
 */
export function displayTaskToolSteps(task: Pick<AgentTask, 'goal' | 'title' | 'history'>): TaskStepRecord[] {
  const goal = task.goal?.trim() || task.title
  return collapseToolSteps(goal, task.history ?? [])
}

export function displayTrunkToolSteps(
  task: Pick<AgentTask, 'goal' | 'title' | 'history'>,
): TaskStepRecord[] {
  const goal = task.goal?.trim() || task.title
  const trunk = (task.history ?? []).filter(
    (step) => step.kind === 'tool' && resolveTaskStepLane(step) === 'trunk',
  )
  return collapseToolSteps(goal, trunk)
}

export function displayBranchToolSteps(
  task: Pick<AgentTask, 'goal' | 'title' | 'history'>,
): TaskStepRecord[] {
  const branch = (task.history ?? []).filter(
    (step) => step.kind === 'tool' && resolveTaskStepLane(step) === 'branch',
  )
  // Keep chronological order; only collapse exact title repeats within branch.
  return dedupeToolStepsByTitle(branch).filter((step) => step.kind === 'tool')
}

export type TaskLaneProgress = {
  trunkSteps: TaskStepRecord[]
  branchSteps: TaskStepRecord[]
  trunkCompleted: number
  trunkTotal: number
  branchOpen: number
}

export function readTrunkStepIds(metadata: Record<string, unknown> | undefined): string[] {
  const raw = metadata?.trunkStepIds
  if (!Array.isArray(raw)) return []
  return raw.filter((id): id is string => typeof id === 'string' && id.length > 0)
}

export function summarizeTaskLaneProgress(
  task: Pick<AgentTask, 'goal' | 'title' | 'history' | 'metadata'>,
): TaskLaneProgress {
  const trunkSteps = displayTrunkToolSteps(task)
  const branchSteps = displayBranchToolSteps(task)
  const trunkIds = new Set(readTrunkStepIds(task.metadata))
  const trunkTotal =
    trunkIds.size > 0
      ? Math.max(trunkIds.size, trunkSteps.length)
      : trunkSteps.length
  const trunkCompleted = trunkSteps.filter(
    (step) => step.status === 'completed' || step.status === 'skipped',
  ).length
  const branchOpen = branchSteps.filter(
    (step) =>
      step.status === 'pending' || step.status === 'running' || step.status === 'failed',
  ).length
  return {
    trunkSteps,
    branchSteps,
    trunkCompleted,
    trunkTotal,
    branchOpen,
  }
}

/** True when SketchUp trunk phases are done enough to accept branch-only edits. */
export function isSketchUpTrunkComplete(
  task: Pick<AgentTask, 'goal' | 'title' | 'history' | 'metadata'>,
): boolean {
  const lanes = summarizeTaskLaneProgress(task)
  if (lanes.trunkTotal > 0) {
    return lanes.trunkCompleted >= lanes.trunkTotal
  }
  // Legacy history without explicit lane / trunkStepIds.
  const completedPhases = (task.history ?? []).filter(
    (step) =>
      step.kind === 'tool' &&
      (step.status === 'completed' || step.status === 'skipped') &&
      looksLikeSketchUpPhaseTitle(step.title),
  )
  return completedPhases.length >= 3
}

export function isBranchOnlyEditMetadata(
  metadata: Record<string, unknown> | undefined | null,
): boolean {
  return metadata?.branchOnlyEdit === true
}
