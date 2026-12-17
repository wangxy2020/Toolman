import { AssistantParametersSchema, type AgentTask } from '@toolman/shared'

import { getAssistantRow } from '../assistant.service'
import { getAgentTask, updateAgentTaskRecord } from './store'

function readAssistantParameters(assistantId: string | undefined) {
  if (!assistantId) return null
  const row = getAssistantRow(assistantId)
  if (!row) return null
  try {
    const parsed = AssistantParametersSchema.safeParse(JSON.parse(row.parametersJson))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

export function readAssistantTaskTokenLimit(assistantId: string | undefined): number | undefined {
  return readAssistantParameters(assistantId)?.taskTokenLimit
}

/** Apply the assistant setting. An empty setting removes any code-imposed task cap. */
export function syncTaskTokenLimitFromAssistant(task: AgentTask): AgentTask {
  const parameters = readAssistantParameters(task.assistantId)
  if (!parameters) return task
  const limit = parameters.taskTokenLimit
  const current = task.budget.maxTotalTokens
  if (limit == null && current == null) return task
  if (limit != null && current === limit) return task

  const budget = { ...task.budget }
  if (limit == null) delete budget.maxTotalTokens
  else budget.maxTotalTokens = limit

  return updateAgentTaskRecord(task.id, { budget })
}

export function syncStoredTaskTokenLimit(taskId: string): AgentTask | null {
  const task = getAgentTask(taskId)
  if (!task) return null
  return syncTaskTokenLimitFromAssistant(task)
}
