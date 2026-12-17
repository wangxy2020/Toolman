import { isActiveTaskStatus, isTerminalTaskStatus, type TaskStatus } from './types.js'
import {
  looksLikeLongTaskContinueIntent,
} from './long-task-contract.js'
import {
  buildSketchUpLongTaskGoal,
  looksLikeSketchUpIncrementalEdit,
  looksLikeSketchUpOrganizeOnly,
  shouldAttachSketchUpLongTask,
} from './sketchup-long-task.js'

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
  /**
   * Small SketchUp edit on a completed session task — reuse trunk history and
   * plan only branch steps (no P1–P8 rewrite).
   */
  branchOnlyEdit?: boolean
}

export function looksLikeContinueIntent(text: string): boolean {
  return looksLikeLongTaskContinueIntent(text)
}

function detectSketchUp(
  userText: string,
  prior: string,
  hasSketchUpMcp?: boolean,
): boolean {
  return shouldAttachSketchUpLongTask(userText, prior, { hasSketchUpMcp })
}

/**
 * Single attach policy for renderer + main.
 * Prefer continue → active/failed task; else explicit flags; else SketchUp detector.
 */
export function resolveLongTaskAttachment(input: LongTaskAttachInput): LongTaskAttachResult {
  const userText = input.userText.trim()
  const goalBase = userText
  const prior = input.priorAssistantText?.trim() ?? ''
  const continueIntent = looksLikeContinueIntent(userText)
  const sketchUp = detectSketchUp(userText, prior, input.hasSketchUpMcp)

  if (input.explicitTaskId) {
    return {
      attach: true,
      reuseSessionTask: !sketchUp || continueIntent,
      goal: sketchUp ? buildSketchUpLongTaskGoal(userText, prior) : goalBase,
      domainId: continueIntent ? 'continue' : sketchUp ? 'sketchup' : 'generic',
      preferExistingTaskId: input.explicitTaskId,
      continueIntent,
    }
  }

  const active = input.activeTask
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
      goal: sketchUp ? buildSketchUpLongTaskGoal(userText, prior) : goalBase,
      domainId: 'continue',
      preferExistingTaskId: active.id,
      continueIntent: true,
    }
  }

  if (input.longTaskFlag || input.autonomousMode) {
    return {
      attach: true,
      reuseSessionTask: !sketchUp,
      goal: sketchUp ? buildSketchUpLongTaskGoal(userText, prior) : goalBase,
      domainId: sketchUp ? 'sketchup' : 'generic',
      continueIntent,
    }
  }

  // Completed SketchUp model + small tweak / organize → reuse task, branch-only plan.
  if (
    sketchUp &&
    active &&
    active.status === 'completed' &&
    (looksLikeSketchUpIncrementalEdit(userText) || looksLikeSketchUpOrganizeOnly(userText))
  ) {
    return {
      attach: true,
      reuseSessionTask: true,
      goal: goalBase,
      domainId: 'sketchup',
      preferExistingTaskId: active.id,
      continueIntent: false,
      branchOnlyEdit: true,
    }
  }

  if (sketchUp) {
    return {
      attach: true,
      // Fresh task unless user is clearly continuing a known session task.
      reuseSessionTask: Boolean(continueIntent && active && !isTerminalTaskStatus(active.status)),
      goal: buildSketchUpLongTaskGoal(userText, prior),
      domainId: 'sketchup',
      preferExistingTaskId:
        continueIntent && active ? active.id : undefined,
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
