import {
  IpcChannel,
  isActiveTaskStatus,
  isTerminalTaskStatus,
  parseSessionActiveTaskId,
  type AgentTask,
} from '@toolman/shared'

export type EnsureLongTaskInput = {
  workspaceId: string
  sessionId: string
  assistantId?: string
  title: string
  goal?: string
  notes?: string
  /** Prefer reusing a non-terminal task already bound to this session. */
  reuseSessionTask?: boolean
  /** Prefer this task id when continuing. */
  preferTaskId?: string
}

function asTask(data: unknown): AgentTask | null {
  if (!data || typeof data !== 'object') return null
  const record = data as Partial<AgentTask>
  if (typeof record.id !== 'string' || typeof record.title !== 'string') return null
  return data as AgentTask
}

async function getTaskById(taskId: string): Promise<AgentTask | null> {
  const result = await window.api.invoke(IpcChannel.TaskGet, { taskId })
  if (!result.ok) return null
  return asTask(result.data)
}

/** Find an active or resumable L2 task for the session, or create one. */
export async function ensureLongTaskForSession(
  input: EnsureLongTaskInput,
): Promise<string | null> {
  const { workspaceId, sessionId, assistantId, title, goal, notes } = input
  if (!workspaceId || !sessionId) return null

  if (input.preferTaskId) {
    const preferred = await getTaskById(input.preferTaskId)
    if (preferred) return preferred.id
  }

  if (input.reuseSessionTask !== false) {
    const existing = await getSessionLongTask(workspaceId, sessionId)
    if (existing && !isTerminalTaskStatus(existing.status)) {
      return existing.id
    }
    if (existing && (existing.status === 'paused' || existing.status === 'pending')) {
      return existing.id
    }

    const listed = await window.api.invoke(IpcChannel.TaskList, {
      workspaceId,
      sessionId,
      pagination: { limit: 10 },
    })
    if (listed.ok) {
      const items = (listed.data as { items?: AgentTask[] }).items ?? []
      const reusable =
        items.find((task) => isActiveTaskStatus(task.status)) ??
        items.find((task) => task.status === 'paused' || task.status === 'pending') ??
        items.find((task) => !isTerminalTaskStatus(task.status))
      if (reusable?.id) return reusable.id
    }
  }

  const created = await window.api.invoke(IpcChannel.TaskCreate, {
    workspaceId,
    sessionId,
    assistantId,
    title: title.trim().slice(0, 200) || '长任务',
    goal: goal?.trim() || title.trim() || undefined,
    notes: notes?.trim() || undefined,
  })
  if (!created.ok) return null
  const task = asTask(created.data)
  return task?.id ?? null
}

/** Prefer session.activeTaskId, then active/paused, then newest listed task. */
export async function getSessionLongTask(
  workspaceId: string,
  sessionId: string,
): Promise<AgentTask | null> {
  const sessionResult = await window.api.invoke(IpcChannel.SessionGet, { id: sessionId })
  if (sessionResult.ok) {
    const session = sessionResult.data as {
      metadata?: Record<string, unknown>
      metadataJson?: string
    }
    let metadata = session.metadata
    if (!metadata && typeof session.metadataJson === 'string') {
      try {
        metadata = JSON.parse(session.metadataJson) as Record<string, unknown>
      } catch {
        metadata = undefined
      }
    }
    const activeId = parseSessionActiveTaskId(metadata ?? null)
    if (activeId) {
      const bound = await getTaskById(activeId)
      if (bound && !isTerminalTaskStatus(bound.status)) return bound
      // Completed parse waiting for confirmation is still this session's task.
      if (bound?.status === 'completed' && bound.metadata?.awaitingFloorplanConfirm === true) return bound
    }
  }

  const listed = await window.api.invoke(IpcChannel.TaskList, {
    workspaceId,
    sessionId,
    pagination: { limit: 8 },
  })
  if (!listed.ok) return null
  const items = (listed.data as { items?: AgentTask[] }).items ?? []
  return (
    items.find((task) => task.sessionId === sessionId && (isActiveTaskStatus(task.status) || task.status === 'paused')) ??
    items.find((task) => task.sessionId === sessionId && task.status === 'pending') ??
    items.find((task) => task.sessionId === sessionId && task.status === 'completed' && task.metadata?.awaitingFloorplanConfirm === true) ??
    null
  )
}
