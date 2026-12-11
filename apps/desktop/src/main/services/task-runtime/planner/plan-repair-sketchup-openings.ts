/**
 * CAD落模 opening guards — keep invent create_door/window off the confirm path.
 * Extracted from plan-repair-sketchup for SRP (pure plan transform).
 */
import type { TaskPlan } from '@toolman/shared'

import {
  looksLikeExplicitModelConfirm,
  looksLikeSketchUpCadGoal,
  looksLikeSketchUpContinueExecuteGoal,
} from './plan-repair-goals.js'

/**
 * CAD confirm落模 must compile openings via design_model walls — strip invent
 * create_door/create_window that bypass host_wall association.
 */
export function stripInventedOpeningsOnCadExecute(plan: TaskPlan): TaskPlan {
  const goal = (plan.goal ?? '').trim()
  const cadExecute =
    looksLikeExplicitModelConfirm(goal) ||
    looksLikeSketchUpContinueExecuteGoal(goal) ||
    plan.steps.some((step) => /execute_project_model/i.test(step.tool?.toolName ?? ''))
  if (!cadExecute) return plan
  if (!looksLikeSketchUpCadGoal(goal) && !looksLikeExplicitModelConfirm(goal)) {
    return plan
  }
  const steps = plan.steps.filter(
    (step) => !/create_door|create_window/i.test(step.tool?.toolName ?? ''),
  )
  if (steps.length === plan.steps.length) return plan
  return { ...plan, steps }
}
