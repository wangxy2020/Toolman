import { describe, expect, it } from 'vitest'

import { compileBriefModel, looksLikeSketchUpBriefModelGoal } from './brief-model'

describe('brief model', () => {
  it('recognizes a no-drawing room brief and ignores drawing jobs', () => {
    expect(looksLikeSketchUpBriefModelGoal('没有图纸，客厅4.2×3.6，主卧3.6×3.3，净高2.8米，帮我建模')).toBe(true)
    expect(looksLikeSketchUpBriefModelGoal('三室两厅，按我给的尺寸在 SketchUp 里建模')).toBe(true)
    expect(looksLikeSketchUpBriefModelGoal('按平面图建模')).toBe(false)
    expect(looksLikeSketchUpBriefModelGoal('创建一个边长1000mm的立方体')).toBe(false)
  })

  it('asks for missing sizes instead of inventing a plan', () => {
    const result = compileBriefModel({ text: '三室两厅，净高2.8米，帮我建模' })
    expect(result.status).toBe('needs_input')
    expect(result.model).toBeNull()
    expect(result.missing.join(' ')).toContain('客厅')
    expect(result.missing.join(' ')).toContain('主卧')
  })

  it('writes shared walls, doors, windows and ceiling zones from room sizes', () => {
    const result = compileBriefModel({
      text: '客厅 4.2×3.6，主卧 3.6×3.3，净高 2800，建模',
    })
    expect(result.status).toBe('ready')
    const model = result.model!
    const walls = model.walls as Record<string, { path: number[][] }>
    const openings = model.openings as Record<string, { type: string; host_wall: string }>
    expect(Object.keys(walls)).toHaveLength(7)
    expect(walls.living_room_east).toBeTruthy()
    expect(Object.values(openings).some((item) => item.type === 'door' && item.host_wall === 'living_room_south')).toBe(true)
    expect(Object.values(openings).some((item) => item.type === 'door' && item.host_wall === 'living_room_east')).toBe(true)
    expect(Object.values(openings).filter((item) => item.type === 'window')).toHaveLength(2)
    expect(Object.keys(model.ceiling_zones as object)).toHaveLength(2)
    expect((model.metadata as { ceiling_height: number }).ceiling_height).toBe(2800)
  })
})
