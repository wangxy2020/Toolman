import { describe, expect, it } from 'vitest'

import { estimateTokenCount, estimateTokenUsage } from './token-usage'

describe('estimateTokenCount', () => {
  it('does not let screenshot base64 dominate the estimate', () => {
    const huge = `prefix data:image/png;base64,${'A'.repeat(800_000)} suffix`
    const tokens = estimateTokenCount(huge)
    expect(tokens).toBeLessThan(2_000)
    expect(tokens).toBeGreaterThan(200)
  })

  it('still scales with ordinary text', () => {
    const small = estimateTokenCount('hello world')
    const large = estimateTokenCount('hello world '.repeat(1_000))
    expect(large).toBeGreaterThan(small * 50)
  })
})

describe('estimateTokenUsage', () => {
  it('sums prompt and completion', () => {
    const usage = estimateTokenUsage('abcd', 'efgh')
    expect(usage.total).toBe(usage.prompt + usage.completion)
  })
})
