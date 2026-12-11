import { describe, expect, it } from 'vitest'

import { resolveDomainAdapter } from './registry'

describe('domain adapter registry', () => {
  it('routes SketchUp goals to sketchup adapter', () => {
    expect(resolveDomainAdapter('按平面图在SU中建模').id).toBe('sketchup')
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
