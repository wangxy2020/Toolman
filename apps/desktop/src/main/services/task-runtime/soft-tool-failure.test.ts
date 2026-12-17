import { describe, expect, it } from 'vitest'

import { looksLikeMcpSoftToolFailure, readMcpSoftToolFailureMessage } from './soft-tool-failure'

describe('looksLikeMcpSoftToolFailure', () => {
  it('treats expanded failure statuses as soft failures', () => {
    expect(looksLikeMcpSoftToolFailure(JSON.stringify({ status: 'blocked_by_qa' }))).toBe(true)
    expect(looksLikeMcpSoftToolFailure(JSON.stringify({ status: 'blocked', reason: 'no' }))).toBe(true)
    expect(looksLikeMcpSoftToolFailure(JSON.stringify({ status: 'incomplete' }))).toBe(true)
    expect(looksLikeMcpSoftToolFailure(JSON.stringify({ status: 'not_executed' }))).toBe(true)
  })

  it('does not treat review/pass outcomes as failures', () => {
    expect(looksLikeMcpSoftToolFailure(JSON.stringify({ status: 'passed' }))).toBe(false)
    expect(looksLikeMcpSoftToolFailure(JSON.stringify({ status: 'needs_confirmation' }))).toBe(false)
    expect(
      looksLikeMcpSoftToolFailure(JSON.stringify({ status: 'failed', checked_count: 2 })),
    ).toBe(false)
  })

  it('reads a short message from blocked_by_qa', () => {
    const message = readMcpSoftToolFailureMessage(
      JSON.stringify({ status: 'blocked_by_qa', reason: 'geometry QA' }),
    )
    expect(message).toContain('blocked_by_qa')
    expect(message).toContain('geometry QA')
  })
})
