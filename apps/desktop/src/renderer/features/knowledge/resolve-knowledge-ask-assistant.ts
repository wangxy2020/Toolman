import {
  isAssistantLibAssistantName,
  isAutomationAssistantName,
  isLegacyPerCourseTeachingAssistant,
  PROJECT_MANAGEMENT_ASSISTANT_NAME,
  type Assistant,
} from '@toolman/shared'
import { isGroupSharedMirrorAssistant } from '../group/group-agent-utils'

const GENERAL_ASSISTANT_NAME = '通用智能体'

/**
 * Agent-page-only assistants for knowledge「去提问」.
 * Excludes module agents: 项目管理 / 课堂 / 自动化, plus group mirrors.
 */
export function isKnowledgeAskAssistant(assistant: Assistant): boolean {
  if (isGroupSharedMirrorAssistant(assistant)) return false
  if (isLegacyPerCourseTeachingAssistant(assistant)) return false
  if (isAutomationAssistantName(assistant.name)) return false
  if (isAssistantLibAssistantName(assistant.name)) return false
  if (assistant.name.trim() === PROJECT_MANAGEMENT_ASSISTANT_NAME) return false
  return true
}

/**
 * Pick which agent should receive knowledge「去提问」.
 * Prefers the current active agent when it is agent-page-only; otherwise 通用智能体,
 * else the first askable agent.
 */
export function resolveKnowledgeAskAssistant(
  assistants: Assistant[],
  preferredId?: string | null,
): Assistant | null {
  const candidates = assistants.filter(isKnowledgeAskAssistant)
  if (candidates.length === 0) return null

  if (preferredId) {
    const preferred = candidates.find((assistant) => assistant.id === preferredId)
    if (preferred) return preferred
  }

  const general = candidates.find((assistant) => assistant.name.trim() === GENERAL_ASSISTANT_NAME)
  if (general) return general

  return candidates[0] ?? null
}
