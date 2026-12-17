import type { TaskTokenBudget } from './types.js'

/** Task-level step failure retries before marking the task failed (MVP). */
export const TASK_MAX_RETRY_COUNT = 3

/** Pause between automatic step retries so the executor does not busy-loop. */
export const TASK_RETRY_DELAY_MS = 400

export function isTaskBudgetExhausted(budget: TaskTokenBudget): boolean {
  const limit = budget.maxTotalTokens
  if (typeof limit !== 'number' || limit <= 0) return false
  return budget.used.total >= limit
}

export function isTaskRetryLimitReached(retryCount: number): boolean {
  return retryCount >= TASK_MAX_RETRY_COUNT
}
