import { describe, expect, it } from 'vitest'

import { createDefaultTaskTokenBudget } from './token-budget.js'
import { isTaskBudgetExhausted, isTaskRetryLimitReached, TASK_MAX_RETRY_COUNT, TASK_RETRY_DELAY_MS } from './limits.js'

describe('task runtime limits', () => {
  it('defines max retry count as 3', () => {
    expect(TASK_MAX_RETRY_COUNT).toBe(3)
  })

  it('detects budget exhaustion only when a task token limit is set', () => {
    const unlimited = createDefaultTaskTokenBudget('network')
    unlimited.used.total = 9_000_000
    expect(unlimited.maxTotalTokens).toBeUndefined()
    expect(isTaskBudgetExhausted(unlimited)).toBe(false)

    const budget = createDefaultTaskTokenBudget('local', { maxTotalTokens: 250_000 })
    expect(isTaskBudgetExhausted(budget)).toBe(false)

    budget.used.total = budget.maxTotalTokens!
    expect(isTaskBudgetExhausted(budget)).toBe(true)
    budget.used.total = budget.maxTotalTokens! - 1
    expect(isTaskBudgetExhausted(budget)).toBe(false)
  })

  it('defines a retry delay so the executor does not busy-loop', () => {
    expect(TASK_RETRY_DELAY_MS).toBeGreaterThan(0)
  })

  it('detects retry limit', () => {
    expect(isTaskRetryLimitReached(0)).toBe(false)
    expect(isTaskRetryLimitReached(2)).toBe(false)
    expect(isTaskRetryLimitReached(3)).toBe(true)
  })
})
