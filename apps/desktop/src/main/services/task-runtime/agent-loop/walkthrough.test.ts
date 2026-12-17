import { describe, expect, it } from 'vitest'

import { planWalkthrough } from './walkthrough'

describe('walkthrough path', () => {
  it('walks rooms from west to east and records more than one frame', () => {
    const plan = planWalkthrough({
      spaces: {
        bedroom: { name: '主卧', center: [6000, 1500, 0] },
        living: { name: '客厅', center: [2000, 1800, 0] },
      },
    })
    expect(plan.rooms).toEqual(['客厅', '主卧'])
    expect(plan.frames.length).toBeGreaterThan(2)
    expect(plan.frames[0]?.eye[2]).toBe(1600)
    expect(plan.frames.at(-1)?.eye[0]).toBe(6000)
  })
})
