import { describe, expect, it } from 'vitest'

import { resolveDomainAdapter } from './registry'

describe('domain adapter registry', () => {
  it('routes by SketchUp capability, not by the words', () => {
    expect(resolveDomainAdapter('帮我看看', { hasSketchUpMcp: true }).id).toBe('sketchup')
    expect(resolveDomainAdapter('按平面图在SU中建模').id).toBe('generic')
  })

  it('routes excel goals to excel-directory adapter', () => {
    expect(
      resolveDomainAdapter('检查文件夹内的项目，统计每个价格表的货币和 IPC 金额').id,
    ).toBe('excel-directory')
  })

  it('falls back to generic', () => {
    expect(resolveDomainAdapter('帮我写一首诗').id).toBe('generic')
  })
})
