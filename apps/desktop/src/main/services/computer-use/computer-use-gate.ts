import { isAutomationAssistantName } from '@toolman/shared'

import { getAssistantRow } from '../assistant.service'
import { listStoredWorkflows } from '../community/workflow-store.service'

/** Resolve whether Computer Use tools may be offered for this session/assistant. */
export function resolveComputerUseEnabled(options: {
  sessionId?: string | null
  assistantId?: string | null
}): boolean {
  const assistant = options.assistantId ? getAssistantRow(options.assistantId) : null
  if (!assistant || !isAutomationAssistantName(assistant.name)) {
    return false
  }

  const sessionId = options.sessionId?.trim()
  if (!sessionId) return false

  const workflows = listStoredWorkflows()
  const match =
    workflows.find((item) => item.sessionId === sessionId) ??
    workflows.find((item) => item.sessionId === sessionId && item.parentId)

  if (!match) {
    // Automation session without a bound workflow: allow CU only if any active
    // root task explicitly opted in via allowComputerUse — otherwise require binding.
    return false
  }

  return match.allowComputerUse === true
}

export function findWorkflowAllowComputerUse(sessionId: string | null | undefined): boolean {
  if (!sessionId) return false
  const match = listStoredWorkflows().find((item) => item.sessionId === sessionId)
  return match?.allowComputerUse === true
}
