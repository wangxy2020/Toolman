import type { AgentTask } from '@toolman/shared'

import { parseAssistantRuntime } from '../../agent-runtime'
import { getAssistantRow } from '../../assistant.service'

interface AgentUserTurn {
  text: string
  /** Index in task.history where this turn's tool steps begin. */
  historyStart: number
}

/** The user's messages to this task, oldest first. A task without turns has one: its goal. */
export function readAgentUserTurns(task: Pick<AgentTask, 'goal' | 'title' | 'metadata'>): AgentUserTurn[] {
  const raw = task.metadata?.userTurns
  if (Array.isArray(raw)) {
    const turns = raw
      .map((item) => {
        const row = item as { text?: unknown; historyStart?: unknown }
        return { text: String(row?.text ?? '').trim(), historyStart: Number(row?.historyStart ?? 0) }
      })
      .filter((turn) => turn.text && Number.isFinite(turn.historyStart))
    if (turns.length > 0) return turns
  }
  const goal = (task.goal?.trim() || task.title || '').trim()
  return goal ? [{ text: goal, historyStart: 0 }] : []
}

/**
 * A task whose assistant can drive SketchUp runs in the tool-calling agent loop.
 * Decided by the assistant's tools, never by the words of the request.
 */
export function taskUsesSketchUpAgent(task: Pick<AgentTask, 'assistantId' | 'workspaceId' | 'metadata'>): boolean {
  if (task.metadata?.agentLoop === true) return true
  if (!task.assistantId) return false
  try {
    const runtime = parseAssistantRuntime(getAssistantRow(task.assistantId), task.workspaceId)
    return runtime.mcpServerIds.some((id) => /sketchup/i.test(String(id)))
  } catch {
    return false
  }
}
