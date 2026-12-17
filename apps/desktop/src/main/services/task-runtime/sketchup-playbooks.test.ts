import { describe, expect, it } from 'vitest'

import {
  buildSketchUpPlaybookSection,
  selectSketchUpPlaybookIds,
} from './sketchup-playbooks'

describe('sketchup-playbooks', () => {
  it('selects parse for floorplan recognition goals', () => {
    expect(selectSketchUpPlaybookIds('解析 PLY_floor plan.dwg 图纸')).toEqual(['parse'])
  })

  it('selects confirm_execute for 落模确认', () => {
    expect(selectSketchUpPlaybookIds('确认后落模')).toContain('confirm_execute')
  })

  it('keeps parse and modeling in one drawing-to-model request', () => {
    expect(selectSketchUpPlaybookIds('工作区中有一份PLY.dwg图纸，按图纸建模。')).toEqual(['parse', 'confirm_execute'])
  })

  it('selects room_shell for plain room goals', () => {
    expect(selectSketchUpPlaybookIds('建一个宽4000深5000的矩形房间')).toEqual(['room_shell'])
  })

  it('selects branch_edit for opening on named wall', () => {
    expect(selectSketchUpPlaybookIds('在创建的房间南墙上开洞')).toContain('branch_edit')
  })

  it('embeds playbook text into planner section', () => {
    const section = buildSketchUpPlaybookSection('确认后落模')
    expect(section).toContain('design_model 为权威几何')
    expect(section).toContain('execute_project_model')
  })
})
