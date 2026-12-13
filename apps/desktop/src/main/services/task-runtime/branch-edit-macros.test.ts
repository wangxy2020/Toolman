import { describe, expect, it } from 'vitest'

import {
  extractNamedTarget,
  listSketchUpMacroIntentIds,
  splitSketchUpMacroClauses,
  tryMatchSketchUpBranchEditMacro,
} from './branch-edit-macros'

describe('tryMatchSketchUpBranchEditMacro', () => {
  it('exposes stable intent priority list', () => {
    expect(listSketchUpMacroIntentIds()[0]).toBe('organize')
    expect(listSketchUpMacroIntentIds()).toContain('delete')
    expect(listSketchUpMacroIntentIds()).toContain('rename')
  })

  it('matches left move with cm → mm deltas', () => {
    const match = tryMatchSketchUpBranchEditMacro('沙发左移 20cm')
    expect(match).not.toBeNull()
    expect(match!.intent).toBe('translate')
    expect(match!.summary.startsWith('宏：')).toBe(true)
    expect(match!.steps[0]?.tool?.toolName).toContain('resolve_entities')
    const args = JSON.parse(match!.steps[1]!.tool!.argsJson) as {
      delta_x: number
      entity_ids: string[]
    }
    expect(args.delta_x).toBe(-200)
    expect(args.entity_ids).toEqual(['__RESOLVE__'])
  })

  it('matches rotate degrees', () => {
    const match = tryMatchSketchUpBranchEditMacro('旋转 45 度')
    expect(match).not.toBeNull()
    expect(match!.intent).toBe('rotate')
    const args = JSON.parse(match!.steps[1]!.tool!.argsJson) as { angle: number; axis: string }
    expect(args.angle).toBe(45)
    expect(args.axis).toBe('+z')
  })

  it('matches organize / group-by-type requests', () => {
    const match = tryMatchSketchUpBranchEditMacro(
      '工作区中模型文件su test1中，将模型中的组件按类型、名称创建群组并命名。',
    )
    expect(match).not.toBeNull()
    expect(match!.intent).toBe('organize')
    expect(match!.steps[0]?.tool?.toolName).toContain('organize_project_entities')
    const args = JSON.parse(match!.steps[0]!.tool!.argsJson) as { scheme: string; force: boolean }
    expect(args.scheme).toBe('by_category')
    expect(args.force).toBe(true)
  })

  it('matches delete / rename / set_layer / scale / copy', () => {
    expect(tryMatchSketchUpBranchEditMacro('删除选中')?.intent).toBe('delete')
    const rename = tryMatchSketchUpBranchEditMacro('改名为 主卧床')
    expect(rename?.intent).toBe('rename')
    expect(JSON.parse(rename!.steps[1]!.tool!.argsJson).name).toBe('主卧床')
    const layer = tryMatchSketchUpBranchEditMacro('放到 家具 层')
    expect(layer?.intent).toBe('set_layer')
    expect(JSON.parse(layer!.steps[1]!.tool!.argsJson).layer).toBe('家具')
    const scale = tryMatchSketchUpBranchEditMacro('放大 1.2 倍')
    expect(scale?.intent).toBe('scale')
    expect(JSON.parse(scale!.steps[1]!.tool!.argsJson).scale).toBe(1.2)
    const copy = tryMatchSketchUpBranchEditMacro('右复制 500mm')
    expect(copy?.intent).toBe('copy')
    expect(JSON.parse(copy!.steps[1]!.tool!.argsJson).delta_x).toBe(500)
  })

  it('extracts named targets before move verbs', () => {
    expect(extractNamedTarget('主卧床左移 200mm')).toBe('主卧床')
  })

  it('matches create cube / create_box to create_box MCP (not room shell)', () => {
    const match = tryMatchSketchUpBranchEditMacro(
      '测试，在打开的sketchup中，创建一个连长1000mm的立方体。',
    )
    expect(match).not.toBeNull()
    expect(match!.intent).toBe('create_box')
    expect(match!.steps[0]?.tool?.toolName).toContain('create_box')
    expect(match!.steps[0]?.tool?.toolName).not.toContain('build_and_execute')
    const args = JSON.parse(match!.steps[0]!.tool!.argsJson) as {
      width: number
      depth: number
      height: number
    }
    expect(args.width).toBe(1000)
    expect(args.depth).toBe(1000)
    expect(args.height).toBe(1000)
  })

  it('ignores polluted prior digests that mention build_and_execute', () => {
    const match = tryMatchSketchUpBranchEditMacro(
      [
        '用 create_box，边长 1000mm',
        '',
        '【前序分析摘要】',
        '## 步骤进度',
        '✗ 使用 build_and_execute_rectangular_space 创建 1000x1000x1000 的立方体',
      ].join('\n'),
    )
    expect(match?.intent).toBe('create_box')
    expect(match!.steps[0]?.tool?.toolName).toContain('create_box')
  })

  it('matches wall / room / furniture / door create families (not room shell for primitives)', () => {
    const wall = tryMatchSketchUpBranchEditMacro('在客厅加一面墙，长4000mm高2400mm')
    expect(wall?.intent).toBe('create_wall')
    expect(wall!.steps[0]?.tool?.toolName).toContain('create_wall')
    expect(wall!.steps[0]?.tool?.toolName).not.toContain('build_and_execute')

    const room = tryMatchSketchUpBranchEditMacro('建一个宽4000mm深5000mm高3000mm的矩形房间')
    expect(room?.intent).toBe('room_shell')
    expect(room!.steps[0]?.tool?.toolName).toContain('build_and_execute_rectangular_space')

    const bed = tryMatchSketchUpBranchEditMacro('在 SketchUp 里放一张床')
    expect(bed?.intent).toBe('place_furniture')
    expect(bed!.steps.some((s) => s.tool?.toolName.includes('place_component'))).toBe(true)
    expect(bed!.steps.some((s) => s.tool?.toolName.includes('build_and_execute'))).toBe(false)

    const door = tryMatchSketchUpBranchEditMacro('在选中墙上开门')
    expect(door?.intent).toBe('create_opening')
    expect(door!.steps.some((s) => s.tool?.toolName.includes('create_door'))).toBe(true)

    const southOpening = tryMatchSketchUpBranchEditMacro('在创建的房间南墙上开洞')
    expect(southOpening?.intent).toBe('create_opening')
    expect(southOpening!.steps.some((s) => s.tool?.toolName.includes('resolve_entities'))).toBe(
      true,
    )
    expect(southOpening!.steps.some((s) => s.tool?.toolName.includes('create_door'))).toBe(true)
    const resolveArgs = JSON.parse(
      southOpening!.steps.find((s) => s.tool?.toolName.includes('resolve_entities'))!.tool!.argsJson,
    )
    expect(resolveArgs.name).toBe('living_room_south')
    const doorArgs = JSON.parse(
      southOpening!.steps.find((s) => s.tool?.toolName.includes('create_door'))!.tool!.argsJson,
    )
    expect(doorArgs.position_x).toBe(1000)
    expect(doorArgs.wall_id).toBe('__RESOLVE__')
  })

  it('matches 5*5m room with walls/door/window via create_rectangular_room openings', () => {
    const match = tryMatchSketchUpBranchEditMacro('画一个5*5m的房间，要有墙、门和窗户')
    expect(match?.intent).toBe('room_shell')
    expect(match!.steps[0]?.tool?.toolName).toContain('create_rectangular_room')
    const args = JSON.parse(match!.steps[0]!.tool!.argsJson)
    expect(args.width).toBe(5000)
    expect(args.depth).toBe(5000)
    expect(args.height).toBe(3000)
    expect(args.include_door).toBe(true)
    expect(args.include_window).toBe(true)
    expect(match!.steps.some((s) => s.tool?.toolName.includes('organize_project_entities'))).toBe(
      true,
    )
  })

  it('inherits units in 5m×4 room dims without openings', () => {
    const match = tryMatchSketchUpBranchEditMacro('建一个5m×4的矩形房间')
    expect(match?.intent).toBe('room_shell')
    expect(match!.steps[0]?.tool?.toolName).toContain('build_and_execute_rectangular_space')
    const args = JSON.parse(match!.steps[0]!.tool!.argsJson)
    expect(args.width).toBe(5000)
    expect(args.depth).toBe(4000)
    expect(args.space_type).toBe('living_room')
    expect(match!.steps.some((s) => s.tool?.toolName.includes('organize_project_entities'))).toBe(
      true,
    )
  })

  it('returns null for unrelated text', () => {
    expect(tryMatchSketchUpBranchEditMacro('今天天气怎么样')).toBeNull()
  })

  it('does not let room_shell steal a floorplan sentence', () => {
    expect(tryMatchSketchUpBranchEditMacro('按平面图建一个4×5的房间')).toBeNull()
    expect(tryMatchSketchUpBranchEditMacro('导入这张户型图，生成可编辑模型')).toBeNull()
    expect(tryMatchSketchUpBranchEditMacro('沙发左移 20cm')?.intent).toBe('translate')
  })

  it('splits numbered requests without breaking decimals', () => {
    expect(splitSketchUpMacroClauses('1、将模型中的门窗都删除。2、建模型类型创建群组。')).toEqual([
      '将模型中的门窗都删除',
      '建模型类型创建群组',
    ])
    expect(splitSketchUpMacroClauses('沙发左移 1.5米')).toEqual(['沙发左移 1.5米'])
  })

  it('does not drop a request it cannot match when the message has several', () => {
    expect(tryMatchSketchUpBranchEditMacro('1、给沙发换个颜色更好看。2、按类型创建群组')).toBeNull()
    expect(tryMatchSketchUpBranchEditMacro('按类型创建群组')?.intent).toBe('organize')
  })

  it('removes door/window infills then organizes, in the order asked', () => {
    const match = tryMatchSketchUpBranchEditMacro('1、将模型中的门窗都删除。2、建模型类型创建群组。')
    expect(match).not.toBeNull()
    const tools = match!.steps.map((step) => step.tool?.toolName ?? '')
    expect(tools[0]).toMatch(/query_entities$/)
    expect(JSON.parse(match!.steps[0].tool!.argsJson).layer).toBe('Doors')
    expect(tools[1]).toMatch(/delete_entity$/)
    expect(tools[2]).toMatch(/query_entities$/)
    expect(JSON.parse(match!.steps[2].tool!.argsJson).layer).toBe('Windows')
    expect(tools[3]).toMatch(/delete_entity$/)
    expect(tools[4]).toMatch(/organize_project_entities$/)
  })

  it('picks the infill type from the request and leaves named or opening deletes alone', () => {
    expect(JSON.parse(tryMatchSketchUpBranchEditMacro('把所有窗户删掉')!.steps[0].tool!.argsJson).layer).toBe(
      'Windows',
    )
    expect(tryMatchSketchUpBranchEditMacro('删除所有门')?.intent).toBe('remove_opening_infills')
    expect(tryMatchSketchUpBranchEditMacro('删除 门_001')?.intent).toBe('delete')
    expect(tryMatchSketchUpBranchEditMacro('删除所有洞口')).toBeNull()
  })

  it('treats 保留洞口 as keeping the openings, and still groups by model type', () => {
    const match = tryMatchSketchUpBranchEditMacro(
      '1、将模型中的所有门窗都删除，但保留洞口。2、按模型类型创建群组。',
    )
    expect(match).not.toBeNull()
    const tools = match!.steps.map((step) => step.tool?.toolName ?? '')
    expect(tools[0]).toMatch(/query_entities$/)
    expect(JSON.parse(match!.steps[0].tool!.argsJson).layer).toBe('Doors')
    expect(tools.some((name) => name.includes('delete_entity'))).toBe(true)
    expect(tools.at(-1)).toMatch(/organize_project_entities$/)
    expect(tryMatchSketchUpBranchEditMacro('删除墙上的门窗')?.intent).toBe('remove_opening_infills')
    expect(tryMatchSketchUpBranchEditMacro('删除墙')).toBeNull()
  })

  it('runs every clause when each one matches', () => {
    const match = tryMatchSketchUpBranchEditMacro('1、沙发左移 20cm；2、沙发改名为 主沙发')
    expect(match).not.toBeNull()
    expect(match!.summary).toContain('；')
    expect(match!.steps.some((step) => /translate|move/i.test(step.tool?.toolName ?? ''))).toBe(true)
    expect(match!.steps.some((step) => /rename/i.test(step.tool?.toolName ?? ''))).toBe(true)
  })

  it('never sends a category phrase as an entity name to delete', () => {
    expect(tryMatchSketchUpBranchEditMacro('删除所有墙')).toBeNull()
    expect(tryMatchSketchUpBranchEditMacro('删除全部家具')).toBeNull()
    expect(tryMatchSketchUpBranchEditMacro('删除 门_001')?.intent).toBe('delete')
  })
})
