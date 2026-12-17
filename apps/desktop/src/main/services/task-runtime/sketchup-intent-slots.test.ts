import { describe, expect, it } from 'vitest'

import {
  compileSketchUpSlotFill,
  tryHeuristicSketchUpSlotFill,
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

  it('does not treat a floorplan modeling resend as an organize edit', () => {
    const goal = [
      '工作区中有一份PLY.dwg图纸，按右下角的平面图建模。',
      '',
      '【前序分析摘要】',
      '✗ organize_project_entities',
      '项目：su test',
      '文件：/Users/wangxy/su test/design_model.json',
    ].join('\n')
    expect(tryHeuristicSketchUpSlotFill(goal)).toBeNull()
  })
})
