import { isActiveTaskStatus, isTerminalTaskStatus, type TaskStatus } from './types.js'
import {
  looksLikeLongTaskContinueIntent,
} from './long-task-contract.js'

export type LongTaskAttachActiveTask = {
  id: string
  status: TaskStatus
}

export type LongTaskAttachInput = {
  userText: string
  priorAssistantText?: string | null
  /** Assistant has sketchup-mcp (or equivalent CAD) enabled. */
  hasSketchUpMcp?: boolean
  autonomousMode?: boolean
  longTaskFlag?: boolean
  /** Explicit taskId from caller (workflow / options). */
  explicitTaskId?: string | null
  /** Session-bound active task, if any. */
  activeTask?: LongTaskAttachActiveTask | null
}

export type LongTaskAttachResult = {
  /** Whether this turn should run L2 orchestration. */
  attach: boolean
  /** Prefer a fresh task (do not reuse session binding). */
  reuseSessionTask: boolean
  /** Goal text for createTask / orchestration. */
  goal: string
  /** Domain hint for adapters / logging. */
  domainId: 'sketchup' | 'generic' | 'continue' | null
  /**
   * When continuing an in-flight/failed resumable task via keywords,
   * prefer this existing taskId instead of creating a new one.
   */
  preferExistingTaskId?: string
  /** True when the user intends to resume rather than start a new plan. */
  continueIntent?: boolean
}

export function looksLikeContinueIntent(text: string): boolean {
  return looksLikeLongTaskContinueIntent(text)
}

/**
 * Single attach policy for renderer + main.
 * A SketchUp assistant sends every message to the session's agent task as its next turn;
 * the model reads the words. Other assistants keep the continue / flag policy.
 */
export function resolveLongTaskAttachment(input: LongTaskAttachInput): LongTaskAttachResult {
  const userText = input.userText.trim()
  const goalBase = userText
  const active = input.activeTask

  if (input.hasSketchUpMcp) {
    const taskId = input.explicitTaskId || active?.id
    return {
      attach: true,
      reuseSessionTask: true,
      goal: goalBase,
      domainId: 'sketchup',
      ...(taskId ? { preferExistingTaskId: taskId } : {}),
      continueIntent: false,
    }
  }

  const continueIntent = looksLikeContinueIntent(userText)

  if (input.explicitTaskId) {
    return {
      attach: true,
      reuseSessionTask: true,
      goal: goalBase,
      domainId: continueIntent ? 'continue' : 'generic',
      preferExistingTaskId: input.explicitTaskId,
      continueIntent,
    }
  }

  if (
    active &&
    continueIntent &&
    (isActiveTaskStatus(active.status) ||
      active.status === 'paused' ||
      active.status === 'failed' ||
      active.status === 'pending' ||
      active.status === 'completed')
  ) {
    return {
      attach: true,
      reuseSessionTask: true,
      goal: goalBase,
      domainId: 'continue',
      preferExistingTaskId: active.id,
      continueIntent: true,
    }
  }

  if (input.longTaskFlag || input.autonomousMode) {
    return {
      attach: true,
      reuseSessionTask: true,
      goal: goalBase,
      domainId: 'generic',
      continueIntent,
    }
  }

  if (active && !isTerminalTaskStatus(active.status) && continueIntent) {
    return {
      attach: true,
      reuseSessionTask: true,
      goal: goalBase,
      domainId: 'continue',
      preferExistingTaskId: active.id,
      continueIntent: true,
    }
  }

  return {
    attach: false,
    reuseSessionTask: true,
    goal: goalBase,
    domainId: null,
    continueIntent,
  }
}
