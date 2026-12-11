import { describe, expect, it } from 'vitest'

import {
  compileSketchUpSlotFill,
  validateSketchUpSlotFill,
} from './sketchup-intent-slots'

describe('sketchup-intent-slots', () => {
  it('rejects missing required slots', () => {
    const result = validateSketchUpSlotFill({ templateId: 'rename', slots: {} })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toContain('name')
  })

  it('compiles translate slots to move_entity steps', () => {
    const result = validateSketchUpSlotFill({
      templateId: 'translate',
      slots: { delta_x: 100, delta_y: 0, delta_z: 0 },
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const steps = compileSketchUpSlotFill(result.fill)
    expect(steps).toHaveLength(2)
    expect(steps[1]?.tool?.toolName).toContain('move_entity')
  })
})
