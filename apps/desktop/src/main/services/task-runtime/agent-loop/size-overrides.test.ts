import { describe, expect, it } from 'vitest'

import { applyUserSizeOverrides } from './size-overrides'

describe('user size overrides', () => {
  it('lets the current user size replace the drawing size and records the difference', () => {
    const model: Record<string, unknown> = {
      metadata: { ceiling_height: 2600 },
      spaces: {
        living: { name: '客厅', bounds: { min: [0, 0, 0], max: [4000, 3000, 2600] } },
      },
      walls: {
        east: { path: [[4000, 0, 0], [4000, 3000, 0]], height: 2600 },
        north: { path: [[0, 3000, 0], [4000, 3000, 0]], height: 2600 },
      },
    }
    const conflicts = applyUserSizeOverrides(model, '客厅 4.2×3.6，净高 2800，按图纸建模')
    expect(conflicts.map((item) => item.target)).toEqual(['净高', '客厅开间', '客厅进深'])
    expect((model.metadata as { ceiling_height: number }).ceiling_height).toBe(2800)
    expect((model.spaces as { living: { bounds: { max: number[] } } }).living.bounds.max.slice(0, 2)).toEqual([4200, 3600])
    expect((model.walls as { east: { path: number[][] } }).east.path[0]?.[0]).toBe(4200)
  })
})
