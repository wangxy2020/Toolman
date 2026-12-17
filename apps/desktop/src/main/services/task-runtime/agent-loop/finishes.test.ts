import { describe, expect, it } from 'vitest'

import { classifyFinishEntity, materialMatches, parseFinishesFromText } from './finishes'
import { compileBriefModel } from './brief-model'

describe('finishes', () => {
  it('records white walls and oak floors from the user brief', () => {
    const finishes = parseFinishesFromText('客厅 4.2×3.6，净高 2800，原木地板、白墙，建模')
    expect(finishes?.walls).toMatchObject({ name: '白墙', material_id: 'wall_white', color: '#F7F7F5' })
    expect(finishes?.floors).toMatchObject({ name: '原木地板', material_id: 'floor_oak', color: '#C4A77D' })
  })

  it('writes those finishes into the brief model', () => {
    const result = compileBriefModel({ text: '客厅 4.2×3.6，净高 2800，原木地板、白墙，建模' })
    expect(result.status).toBe('ready')
    expect(result.model?.finishes).toMatchObject({
      walls: { material_id: 'wall_white' },
      floors: { material_id: 'floor_oak' },
    })
  })

  it('matches painted walls by material id or color', () => {
    expect(classifyFinishEntity({ name: '墙_客厅_南', layer: 'Walls' })).toBe('walls')
    expect(materialMatches({ material: 'wall_white' }, { name: '白墙', material_id: 'wall_white', color: '#F7F7F5' })).toBe(true)
    expect(materialMatches({ material_color: '#C4A77D' }, { name: '原木地板', material_id: 'floor_oak', color: '#C4A77D' })).toBe(true)
  })
})
