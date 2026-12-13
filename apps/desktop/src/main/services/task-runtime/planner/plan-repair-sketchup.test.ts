import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

vi.mock('../task-workspace.service', () => ({
  resolveTaskToolWorkingDirectory: vi.fn(() => ''),
}))
vi.mock('./planner-tool-utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./planner-tool-utils.js')>()
  return {
    ...actual,
    listPlannerToolNamesForTask: vi.fn(() => [
      'mcp__sketchup-mcp-server__get_bridge_info',
      'mcp__sketchup-mcp-server__import_source_pipeline',
      'mcp__sketchup-mcp-server__execute_project_model',
      'mcp__sketchup-mcp-server__get_scene_info',
      'mcp__sketchup-mcp-server__build_and_execute_rectangular_space',
      'mcp__sketchup-mcp-server__capture_design',
      'mcp__sketchup-mcp-server__organize_project_entities',
      'mcp__sketchup-mcp-server__review_import_stages',
      'bash',
    ]),
  }
})

import { resolveTaskToolWorkingDirectory } from '../task-workspace.service'
import {
  looksLikeExplicitModelConfirm,
  looksLikeSketchUpCadGoal,
  looksLikeSketchUpConfirmUtterance,
  looksLikeSketchUpContinueExecuteGoal,
  looksLikeSketchUpFloorplanParseGoal,
  looksLikeParsedFurniturePlacementGoal,
  looksLikeWallContourFloorGoal,
  looksLikeSketchUpFloorplanParseOnlyGoal,
  looksLikeSketchUpGoal,
  looksLikeSketchUpInteriorFitOutGoal,
} from './plan-repair-goals'
import {
  buildSketchUpPhasedPlan,
  coerceSketchUpContinueExecutePlan,
  coerceSketchUpMisroutedPlan,
  findFloorplanRelativePathForTask,
  patchSketchUpPlanToolArgs,
  planHasSketchUpPhaseMarkers,
  repairSketchUpCadPlan,
} from './plan-repair-sketchup'
import { ensureExecutableTaskPlan } from './plan-repair'

describe('plan-repair-sketchup', () => {
  it('detects floorplan → SketchUp goals and broader SU goals', () => {
    expect(
      looksLikeSketchUpCadGoal(
        '工作区中一份平面图，按照最左边的平面图在SU中建模，注意室内净高、门洞和窗口高度',
      ),
    ).toBe(true)
    expect(looksLikeSketchUpCadGoal('在SU中画一个立方体')).toBe(false)
    expect(looksLikeSketchUpGoal('在SU中画一个立方体')).toBe(true)
    expect(looksLikeSketchUpInteriorFitOutGoal('按平面图在SU建模并摆放家具灯具')).toBe(true)
  })

  it('keeps LLM SketchUp plans and only drops fantasy CAD bash builders', () => {
    const root = mkdtempSync(join(tmpdir(), 'tm-su-cad-'))
    writeFileSync(join(root, 'PLY_floor plan.dwg'), 'dwg')
    vi.mocked(resolveTaskToolWorkingDirectory).mockReturnValue(root)

    const task = {
      id: '550e8400-e29b-41d4-a716-446655440099',
      workspaceId: '00000000-0000-0000-0000-000000000002',
      assistantId: 'assistant-1',
      workspaceRoot: root,
      metadata: {},
    }
    const fantasy = {
      goal: '将平面图导入SU并按左侧平面建模（含净高门洞与家具）',
      summary: 'llm',
      steps: [
        {
          kind: 'tool' as const,
          title: 'fake build',
          tool: {
            toolName: 'bash',
            argsJson: JSON.stringify({
              command: 'python3 build_sketchup_script.py && ruby model_build.rb',
            }),
          },
        },
        {
          kind: 'tool' as const,
          title: '导入',
          tool: {
            toolName: 'mcp__sketchup-mcp-server__import_source_pipeline',
            argsJson: JSON.stringify({ project_path: '.', source_path: 'PLY_floor plan.dwg' }),
          },
        },
        {
          kind: 'tool' as const,
          title: '截图',
          tool: {
            toolName: 'mcp__sketchup-mcp-server__capture_design',
            argsJson: '{}',
          },
        },
      ],
    }

    const repaired = repairSketchUpCadPlan(fantasy, task)
    expect(planHasSketchUpPhaseMarkers(repaired)).toBe(false)
    expect(repaired.steps.some((step) => step.title === 'fake build')).toBe(false)
    expect(
      repaired.steps.some((step) => step.tool?.toolName.includes('import_source_pipeline')),
    ).toBe(true)
    // Repair must not invent a recognition bash step.
    expect(
      repaired.steps.some(
        (step) =>
          step.tool?.toolName === 'bash' &&
          /floorplan_parse_report|dwg2dxf|ezdxf/i.test(
            JSON.parse(step.tool.argsJson).command as string,
          ),
      ),
    ).toBe(false)
    const capture = repaired.steps.find((step) => step.tool?.toolName.includes('capture_design'))
    expect(capture?.tool?.argsJson).toContain('output_path')
    expect(
      repaired.steps.every((step) => {
        if (step.tool?.toolName !== 'bash') return true
        const args = JSON.parse(step.tool.argsJson) as { command?: string }
        return !/build_sketchup_script|model_build\.rb/i.test(args.command ?? '')
      }),
    ).toBe(true)
  })

  it('detects hand-drawn / image parse goals', () => {
    expect(looksLikeSketchUpFloorplanParseGoal('解析这张手绘户型图，提取可建模信息')).toBe(true)
    expect(looksLikeSketchUpCadGoal('按扫描的平面图 png 在SU中建模')).toBe(true)
  })

  it('prefers root DWG over skill PNGs when filling source_path', () => {
    const root = mkdtempSync(join(tmpdir(), 'tm-su-noise-'))
    mkdirSync(join(root, '.agents', 'skills', 'demo'), { recursive: true })
    for (let i = 0; i < 50; i += 1) {
      writeFileSync(join(root, '.agents', 'skills', 'demo', `sample-${i}.png`), 'png')
    }
    writeFileSync(join(root, 'PLY_floor plan.dwg'), 'dwg')
    vi.mocked(resolveTaskToolWorkingDirectory).mockReturnValue(root)

    const patched = patchSketchUpPlanToolArgs(
      {
        goal: '按解析结果、P3 建模',
        steps: [
          {
            kind: 'tool' as const,
            title: '导入',
            tool: {
              toolName: 'mcp__sketchup-mcp-server__import_source_pipeline',
              argsJson: JSON.stringify({ project_path: '.' }),
            },
          },
        ],
      },
      {
        id: '550e8400-e29b-41d4-a716-446655440090',
        workspaceId: '00000000-0000-0000-0000-000000000002',
        assistantId: 'assistant-1',
        workspaceRoot: root,
        metadata: {},
      },
    )
    expect(JSON.parse(patched.steps[0]!.tool!.argsJson).source_path).toBe('PLY_floor plan.dwg')
  })

  it('fills import source_path from parent of task sandbox workspace', () => {
    const root = mkdtempSync(join(tmpdir(), 'tm-su-wd-'))
    writeFileSync(join(root, 'PLY_floor plan.dwg'), 'dwg')
    const taskRoot = join(root, '.toolman', 'tasks', '550e8400-e29b-41d4-a716-446655440095')
    vi.mocked(resolveTaskToolWorkingDirectory).mockReturnValue(taskRoot)

    const patched = patchSketchUpPlanToolArgs(
      {
        goal: '根据矢量识别报告，确认分区版本P3并开始建模',
        steps: [
          {
            kind: 'tool' as const,
            title: '导入',
            tool: {
              toolName: 'mcp__sketchup-mcp-server__import_source_pipeline',
              argsJson: JSON.stringify({ project_path: '.' }),
            },
          },
        ],
      },
      {
        id: '550e8400-e29b-41d4-a716-446655440095',
        workspaceId: '00000000-0000-0000-0000-000000000002',
        assistantId: 'assistant-1',
        workspaceRoot: taskRoot,
        metadata: { resolvedWorkingDirectory: root },
      },
    )
    const args = JSON.parse(patched.steps[0]!.tool!.argsJson) as Record<string, unknown>
    expect(args.source_path).toBe('PLY_floor plan.dwg')
  })

  it('selects the drawing named in the message when several CAD files remain', () => {
    const root = mkdtempSync(join(tmpdir(), 'tm-su-named-'))
    writeFileSync(join(root, 'PLY_floor plan.dwg'), 'dwg')
    writeFileSync(join(root, 'JJ2-2_floor plan.dwg'), 'dwg')
    vi.mocked(resolveTaskToolWorkingDirectory).mockReturnValue(root)
    expect(
      findFloorplanRelativePathForTask({
        id: '550e8400-e29b-41d4-a716-446655440096',
        workspaceId: '00000000-0000-0000-0000-000000000002',
        assistantId: 'assistant-1',
        workspaceRoot: root,
        metadata: {},
        goal: '解析 JJ2-2_floor plan.dwg 图纸并提取可用于建模的结构化信息',
      }),
    ).toBe('JJ2-2_floor plan.dwg')
  })

  it('treats the desktop parse request as parse-only', () => {
    const goal = '工作区中有一份图纸PLY_floor plan.dwg，解析一下，生成可以建模的信息。'
    expect(looksLikeSketchUpFloorplanParseOnlyGoal(goal)).toBe(true)
  })

  it('does not re-parse when the user asks to place already parsed furniture', () => {
    const goal = '根据已解析的图纸数据，进行家具布置'
    expect(looksLikeParsedFurniturePlacementGoal(goal)).toBe(true)
    expect(looksLikeParsedFurniturePlacementGoal('根据之间解析的数据，进行家具的布置')).toBe(true)
    expect(
      looksLikeParsedFurniturePlacementGoal(
        '根据之间解析出来的家具的数据，在模型中进行家具的落模。',
      ),
    ).toBe(true)
    expect(
      looksLikeExplicitModelConfirm(
        '根据之间解析出来的家具的数据，在模型中进行家具的落模。',
      ),
    ).toBe(false)
    expect(looksLikeSketchUpFloorplanParseOnlyGoal(goal)).toBe(false)
    const repaired = repairSketchUpCadPlan({
      goal: '根据之间解析出来的家具的数据，在模型中进行家具的落模。',
      summary: 'llm',
      steps: [
        {
          kind: 'tool',
          title: '围护落模到 SketchUp',
          tool: {
            toolName: 'mcp__sketchup-mcp-server__execute_project_model',
            argsJson: JSON.stringify({ project_path: '.', clean_before_execute: true }),
          },
        },
        {
          kind: 'tool',
          title: '按类型整理 Outliner',
          tool: {
            toolName: 'mcp__sketchup-mcp-server__organize_project_entities',
            argsJson: JSON.stringify({ project_path: '.' }),
          },
        },
      ],
    })
    expect(repaired.steps.map((step) => step.tool?.toolName)).toEqual([
      'mcp__sketchup-mcp-server__place_parsed_furniture',
      'mcp__sketchup-mcp-server__get_scene_info',
    ])
  })

  it('creates wall-contour floors during the first confirmed modeling pass', () => {
    const goal = '根据已确认的矢量设计模型，执行完整的项目落模和实体组织'
    const root = mkdtempSync(join(tmpdir(), 'tm-su-floor-execute-'))
    writeFileSync(
      join(root, 'design_model.json'),
      JSON.stringify({
        walls: {
          wall_s: { path: [[0, 0, 0], [4000, 0, 0]], thickness: 200, alignment: 'center' },
          wall_e: { path: [[4000, 0, 0], [4000, 3000, 0]], thickness: 200, alignment: 'center' },
          wall_n: { path: [[4000, 3000, 0], [0, 3000, 0]], thickness: 200, alignment: 'center' },
          wall_w: { path: [[0, 3000, 0], [0, 0, 0]], thickness: 200, alignment: 'center' },
        },
        spaces: {
          space_001: {
            name: '主卧',
            footprint: [
              [0, 0, 0],
              [4000, 0, 0],
              [4000, 3000, 0],
              [0, 3000, 0],
            ],
          },
        },
      }),
    )
    vi.mocked(resolveTaskToolWorkingDirectory).mockReturnValue(root)
    const repaired = repairSketchUpCadPlan(
      {
        goal,
        summary: '已确认识别报告，执行落模',
        steps: [
          {
            kind: 'tool',
            title: '围护落模到 SketchUp',
            tool: {
              toolName: 'mcp__sketchup-mcp-server__execute_project_model',
              argsJson: JSON.stringify({ project_path: '.', clean_before_execute: true }),
            },
          },
          {
            kind: 'tool',
            title: '按类型整理 Outliner',
            tool: {
              toolName: 'mcp__sketchup-mcp-server__organize_project_entities',
              argsJson: JSON.stringify({ project_path: '.' }),
            },
          },
          {
            kind: 'tool',
            title: '场景验收',
            tool: {
              toolName: 'mcp__sketchup-mcp-server__get_scene_info',
              argsJson: '{}',
            },
          },
        ],
      },
      {
        id: '550e8400-e29b-41d4-a716-446655440093',
        workspaceId: '00000000-0000-0000-0000-000000000002',
        assistantId: 'assistant-1',
        workspaceRoot: root,
        metadata: {},
      },
    )
    const names = repaired.steps.map((step) => step.tool?.toolName ?? '')
    const executeIdx = names.findIndex((name) => name.includes('execute_project_model'))
    const lineIdx = names.findIndex((name) => name.includes('create_line'))
    const pullIdx = names.findIndex((name) => name.includes('push_pull'))
    const organizeIdx = names.findIndex((name) => name.includes('organize_project_entities'))
    expect(executeIdx).toBeGreaterThanOrEqual(0)
    expect(lineIdx).toBeGreaterThan(executeIdx)
    expect(pullIdx).toBeGreaterThan(lineIdx)
    expect(organizeIdx).toBeGreaterThan(pullIdx)
    expect(names.at(-1)).toContain('get_scene_info')
    const line = repaired.steps[lineIdx]
    expect(JSON.parse(line!.tool!.argsJson)).toMatchObject({
      closed: true,
      name: '地面_主卧',
      layer: 'Floors',
    })
  })

  it('creates floors from the existing wall outline without relaunching SketchUp', () => {
    const goal = '按墙的轮廓创建地面，厚度50mm'
    expect(looksLikeWallContourFloorGoal(goal)).toBe(true)
    expect(looksLikeSketchUpGoal(goal)).toBe(true)
    const root = mkdtempSync(join(tmpdir(), 'tm-su-floor-'))
    writeFileSync(
      join(root, 'design_model.json'),
      JSON.stringify({
        spaces: {
          space_008: {
            name: '主卧',
            footprint: [
              [0, 0, 0],
              [3000, 0, 0],
              [3000, 4000, 0],
              [0, 4000, 0],
            ],
          },
        },
      }),
    )
    vi.mocked(resolveTaskToolWorkingDirectory).mockReturnValue(root)
    const repaired = repairSketchUpCadPlan(
      {
        goal,
        summary: 'llm',
        steps: [
          {
            kind: 'tool',
            title: '启动桥接',
            tool: {
              toolName: 'mcp__sketchup-mcp-server__launch_sketchup_bridge',
              argsJson: '{}',
            },
          },
        ],
      },
      {
        id: '550e8400-e29b-41d4-a716-446655440097',
        workspaceId: '00000000-0000-0000-0000-000000000002',
        assistantId: 'assistant-1',
        workspaceRoot: root,
        metadata: {},
      },
    )
    expect(repaired.steps.map((step) => step.tool?.toolName)).toEqual([
      'mcp__sketchup-mcp-server__query_entities',
      'mcp__sketchup-mcp-server__delete_entity',
      'mcp__sketchup-mcp-server__create_line',
      'mcp__sketchup-mcp-server__push_pull',
      'mcp__sketchup-mcp-server__get_scene_info',
    ])
    expect(JSON.parse(repaired.steps[2]!.tool!.argsJson)).toMatchObject({
      points: [
        [0, 0, 0],
        [3000, 0, 0],
        [3000, 4000, 0],
        [0, 4000, 0],
      ],
      closed: true,
      name: '地面_主卧',
      layer: 'Floors',
    })
    expect(JSON.parse(repaired.steps[3]!.tool!.argsJson)).toMatchObject({
      entity_ids: ['__RESOLVE__'],
      distance: 50,
    })
  })

  it('insets floors to wall inner faces and splits doors on the wall center', () => {
    const goal = '按墙的轮廓创建地面，厚度50mm'
    const root = mkdtempSync(join(tmpdir(), 'tm-su-floor-inner-'))
    writeFileSync(
      join(root, 'design_model.json'),
      JSON.stringify({
        walls: {
          wall_s: { path: [[0, 0, 0], [4000, 0, 0]], thickness: 200, alignment: 'center' },
          wall_e: { path: [[4000, 0, 0], [4000, 3000, 0]], thickness: 200, alignment: 'center' },
          wall_n: { path: [[4000, 3000, 0], [0, 3000, 0]], thickness: 200, alignment: 'center' },
          wall_w: { path: [[0, 3000, 0], [0, 0, 0]], thickness: 200, alignment: 'center' },
        },
        openings: {
          door_1: { type: 'door', host_wall: 'wall_s', offset: 1000, width: 800 },
        },
        spaces: {
          space_001: {
            name: '主卧',
            footprint: [
              [0, 0, 0],
              [4000, 0, 0],
              [4000, 3000, 0],
              [0, 3000, 0],
            ],
          },
        },
      }),
    )
    vi.mocked(resolveTaskToolWorkingDirectory).mockReturnValue(root)
    const repaired = repairSketchUpCadPlan(
      {
        goal,
        summary: 'llm',
        steps: [
          {
            kind: 'tool',
            title: '启动桥接',
            tool: {
              toolName: 'mcp__sketchup-mcp-server__launch_sketchup_bridge',
              argsJson: '{}',
            },
          },
        ],
      },
      {
        id: '550e8400-e29b-41d4-a716-446655440099',
        workspaceId: '00000000-0000-0000-0000-000000000002',
        assistantId: 'assistant-1',
        workspaceRoot: root,
        metadata: {},
      },
    )
    const lineSteps = repaired.steps.filter((step) => step.tool?.toolName.endsWith('create_line'))
    expect(repaired.steps.some((step) => /create_box|create_face/.test(step.tool?.toolName ?? ''))).toBe(false)
    expect(lineSteps).toHaveLength(1)
    expect(repaired.steps.some((step) => step.tool?.toolName.endsWith('push_pull'))).toBe(true)
    const top = JSON.parse(lineSteps[0]!.tool!.argsJson) as { points: number[][] }
    const xy = top.points.map((vertex) => [Math.round(vertex[0]!), Math.round(vertex[1]!)])
    expect(xy).toEqual(
      expect.arrayContaining([
        [100, 100],
        [1000, 100],
        [1000, 0],
        [1800, 0],
        [1800, 100],
        [3900, 100],
        [3900, 2900],
        [100, 2900],
      ]),
    )
    expect(xy.some((point) => point[0] === 0 && point[1] === 0)).toBe(false)
  })

  it('draws the floor through a floor-level opening and stops a window at the inner face', () => {
    const goal = '按墙的轮廓创建地面，厚度50mm'
    const root = mkdtempSync(join(tmpdir(), 'tm-su-floor-opening-'))
    writeFileSync(
      join(root, 'design_model.json'),
      JSON.stringify({
        walls: {
          wall_s: { path: [[0, 0, 0], [4000, 0, 0]], thickness: 200, alignment: 'center' },
          wall_e: { path: [[4000, 0, 0], [4000, 3000, 0]], thickness: 200, alignment: 'center' },
          wall_n: { path: [[4000, 3000, 0], [0, 3000, 0]], thickness: 200, alignment: 'center' },
          wall_w: { path: [[0, 3000, 0], [0, 0, 0]], thickness: 200, alignment: 'center' },
        },
        openings: {
          passage_1: { type: 'opening', host_wall: 'wall_s', offset: 1000, width: 800, sill_height: 0 },
          window_1: { type: 'window', host_wall: 'wall_n', offset: 1200, width: 900, sill_height: 800 },
        },
        spaces: {
          space_001: {
            name: '主卧',
            footprint: [
              [0, 0, 0],
              [4000, 0, 0],
              [4000, 3000, 0],
              [0, 3000, 0],
            ],
          },
        },
      }),
    )
    vi.mocked(resolveTaskToolWorkingDirectory).mockReturnValue(root)
    const repaired = repairSketchUpCadPlan(
      {
        goal,
        summary: 'llm',
        steps: [
          {
            kind: 'tool',
            title: '启动桥接',
            tool: {
              toolName: 'mcp__sketchup-mcp-server__launch_sketchup_bridge',
              argsJson: '{}',
            },
          },
        ],
      },
      {
        id: '550e8400-e29b-41d4-a716-446655440095',
        workspaceId: '00000000-0000-0000-0000-000000000002',
        assistantId: 'assistant-1',
        workspaceRoot: root,
        metadata: {},
      },
    )
    const line = repaired.steps.find((step) => step.tool?.toolName.endsWith('create_line'))
    const points = (JSON.parse(line!.tool!.argsJson) as { points: number[][] }).points
    const xy = points.map((point) => [Math.round(point[0]!), Math.round(point[1]!)])
    expect(xy).toEqual(
      expect.arrayContaining([
        [1000, 100],
        [1000, 0],
        [1800, 0],
        [1800, 100],
      ]),
    )
    expect(xy.some((point) => point[1] === 3000)).toBe(false)
    expect(xy).toEqual(expect.arrayContaining([[3900, 2900], [100, 2900]]))
  })

  it('follows the oblique wall end cut where a door meets the diagonal joint', () => {
    const goal = '按墙的轮廓创建地面，厚度50mm'
    const root = mkdtempSync(join(tmpdir(), 'tm-su-floor-oblique-'))
    writeFileSync(
      join(root, 'design_model.json'),
      JSON.stringify({
        walls: {
          wall_011: {
            path: [[240, 10500, 0], [7375, 10500, 0]],
            thickness: 280,
            alignment: 'center',
            end_cuts: { end: [[7446, 10640], [7375, 10360]] },
          },
          wall_005: {
            path: [[8319.6, 13595.5, 0], [7161.3, 9029.5, 0]],
            thickness: 240,
            alignment: 'center',
          },
          wall_002: { path: [[6355, 10640, 0], [6355, 13400, 0]], thickness: 220, alignment: 'center' },
          wall_015: {
            path: [[0, 13830, 0], [8502.9, 13830, 0]],
            thickness: 410,
            alignment: 'center',
            end_cuts: { end: [[8554.9, 14035], [8203.3, 13625]] },
          },
        },
        openings: {
          door_005: { type: 'door', host_wall: 'wall_011', offset: 6465, width: 670 },
        },
        spaces: {
          space_003: {
            name: '厨房',
            footprint: [
              [6363.8, 10588.4, 0],
              [6350, 13400, 0],
              [6350, 13500, 0],
              [6950, 13850, 0],
              [8255.2, 13608.3, 0],
              [8299.3, 13597.2, 0],
              [7509.5, 10472.3, 0],
              [6554.8, 10495.1, 0],
            ],
          },
        },
      }),
    )
    vi.mocked(resolveTaskToolWorkingDirectory).mockReturnValue(root)
    const repaired = repairSketchUpCadPlan(
      {
        goal,
        summary: 'llm',
        steps: [
          {
            kind: 'tool',
            title: '启动桥接',
            tool: {
              toolName: 'mcp__sketchup-mcp-server__launch_sketchup_bridge',
              argsJson: '{}',
            },
          },
        ],
      },
      {
        id: '550e8400-e29b-41d4-a716-446655440094',
        workspaceId: '00000000-0000-0000-0000-000000000002',
        assistantId: 'assistant-1',
        workspaceRoot: root,
        metadata: {},
      },
    )
    const line = repaired.steps.find((step) => step.tool?.toolName.endsWith('create_line'))
    const points = (JSON.parse(line!.tool!.argsJson) as { points: number[][] }).points
    const xy = points.map((point) => [Math.round(point[0]!), Math.round(point[1]!)])
    expect(xy).toEqual(expect.arrayContaining([[7446, 10640], [7411, 10500]]))
    expect(xy.some((point) => point[0] === 7374 && point[1] === 10640)).toBe(false)
  })

  it('closes a chamfered room corner onto the wall inner faces', () => {
    const goal = '按墙的轮廓创建地面，厚度50mm'
    const root = mkdtempSync(join(tmpdir(), 'tm-su-floor-corner-'))
    writeFileSync(
      join(root, 'design_model.json'),
      JSON.stringify({
        walls: {
          wall_w: { path: [[3407.5, 10640, 0], [3407.5, 13625, 0]], thickness: 245, alignment: 'center' },
          wall_n: { path: [[0, 13830, 0], [8502.9, 13830, 0]], thickness: 410, alignment: 'center' },
          wall_e: { path: [[6355, 10640, 0], [6355, 13400, 0]], thickness: 220, alignment: 'center' },
          wall_s: { path: [[240, 10500, 0], [7375, 10500, 0]], thickness: 280, alignment: 'center' },
          wall_d: { path: [[8319.6, 13595.5, 0], [7161.3, 9029.5, 0]], thickness: 240, alignment: 'center' },
        },
        spaces: {
          space_006: {
            name: '次卧2',
            footprint: [
              [6363.8, 10588.4, 0],
              [6347.4, 10587.9, 0],
              [3400, 10500, 0],
              [3400, 13850, 0],
              [6950, 13850, 0],
              [6350, 13500, 0],
              [6350, 13400, 0],
            ],
          },
        },
      }),
    )
    vi.mocked(resolveTaskToolWorkingDirectory).mockReturnValue(root)
    const repaired = repairSketchUpCadPlan(
      {
        goal,
        summary: 'llm',
        steps: [
          {
            kind: 'tool',
            title: '启动桥接',
            tool: {
              toolName: 'mcp__sketchup-mcp-server__launch_sketchup_bridge',
              argsJson: '{}',
            },
          },
        ],
      },
      {
        id: '550e8400-e29b-41d4-a716-446655440096',
        workspaceId: '00000000-0000-0000-0000-000000000002',
        assistantId: 'assistant-1',
        workspaceRoot: root,
        metadata: {},
      },
    )
    const line = repaired.steps.find((step) => step.tool?.toolName.endsWith('create_line'))
    const points = (JSON.parse(line!.tool!.argsJson) as { points: number[][] }).points
    const xy = points.map((point) => [Math.round(point[0]!), Math.round(point[1]!)])
    expect(xy).toEqual(expect.arrayContaining([[6245, 13625]]))
    expect(xy.some((point) => point[0] === 6350 && point[1] === 13500)).toBe(false)
  })

  it('follows a diagonal room footprint instead of its bounding box', () => {
    const goal = '按墙的轮廓创建地面，厚度50mm'
    const root = mkdtempSync(join(tmpdir(), 'tm-su-floor-diag-'))
    writeFileSync(
      join(root, 'design_model.json'),
      JSON.stringify({
        spaces: {
          space_006: {
            name: '次卧2',
            footprint: [
              [3400, 10500, 0],
              [3400, 13850, 0],
              [6950, 13850, 0],
              [6350, 13500, 0],
              [6350, 10500, 0],
            ],
          },
        },
      }),
    )
    vi.mocked(resolveTaskToolWorkingDirectory).mockReturnValue(root)
    const repaired = repairSketchUpCadPlan(
      {
        goal,
        summary: 'llm',
        steps: [
          {
            kind: 'tool',
            title: '启动桥接',
            tool: {
              toolName: 'mcp__sketchup-mcp-server__launch_sketchup_bridge',
              argsJson: '{}',
            },
          },
        ],
      },
      {
        id: '550e8400-e29b-41d4-a716-446655440098',
        workspaceId: '00000000-0000-0000-0000-000000000002',
        assistantId: 'assistant-1',
        workspaceRoot: root,
        metadata: {},
      },
    )
    const lineSteps = repaired.steps.filter((step) => step.tool?.toolName.endsWith('create_line'))
    expect(repaired.steps.some((step) => /create_box|create_face/.test(step.tool?.toolName ?? ''))).toBe(false)
    expect(lineSteps).toHaveLength(1)
    expect(repaired.steps.some((step) => step.tool?.toolName.endsWith('push_pull'))).toBe(true)
    expect(repaired.steps.length).toBeLessThanOrEqual(32)
    const top = JSON.parse(lineSteps[0]!.tool!.argsJson) as { points: number[][] }
    expect(top.points).toEqual([
      [3400, 10500, 0],
      [3400, 13850, 0],
      [6950, 13850, 0],
      [6350, 13500, 0],
      [6350, 10500, 0],
    ])
    expect(top.points.some((vertex) => vertex[0] === 6950 && vertex[1] === 10500)).toBe(false)
  })

  it('repairs a rewritten floor-thickness batch plan when the task title is a contour floor request', () => {
    vi.mocked(resolveTaskToolWorkingDirectory).mockReturnValue('/tmp/su-floor-repair')
    const ensured = ensureExecutableTaskPlan(
      {
        goal: '将已创建的地面实体转换为具有50mm厚度的实际地坪。',
        summary: 'llm',
        steps: [
          {
            kind: 'tool',
            title: '执行地面厚度微调批处理',
            tool: {
              toolName: 'mcp__sketchup-mcp-server__execute_bridge_operation_batch',
              argsJson: JSON.stringify({
                operations: [{ operationType: 'set_floor_thickness', value: 50 }],
              }),
            },
          },
        ],
      },
      {
        id: '550e8400-e29b-41d4-a716-446655440097',
        workspaceId: '00000000-0000-0000-0000-000000000002',
        assistantId: 'assistant-1',
        workspaceRoot: '/tmp/su-floor-repair',
        title: '按照墙体内轮廓，创建地面，厚度50mm。',
        goal: '按照墙体内轮廓，创建地面，厚度50mm。',
        metadata: {},
      },
    )
    expect(
      ensured.steps.some((step) => step.tool?.toolName.includes('execute_bridge_operation_batch')),
    ).toBe(false)
    expect(
      ensured.steps.some((step) =>
        /query_entities|create_line|push_pull/.test(step.tool?.toolName ?? ''),
      ),
    ).toBe(true)
  })

  it('prepares and QA-checks design_model after canonical floorplan parsing without executing SketchUp', () => {
    const root = mkdtempSync(join(tmpdir(), 'tm-su-parse-'))
    writeFileSync(join(root, 'PLY_floor plan.dwg'), 'dwg')
    vi.mocked(resolveTaskToolWorkingDirectory).mockReturnValue(root)
    const task = {
      id: '550e8400-e29b-41d4-a716-446655440096',
      workspaceId: '00000000-0000-0000-0000-000000000002',
      assistantId: 'assistant-1',
      workspaceRoot: root,
      metadata: {},
    }
    const coarseOnly = {
      goal: '解析 PLY_floor plan.dwg 图纸并提取可用于建模的结构化信息',
      summary: 'llm',
      steps: [
        {
          kind: 'tool' as const,
          title: '导入',
          tool: {
            toolName: 'mcp__sketchup-mcp-server__import_source_pipeline',
            argsJson: JSON.stringify({ project_path: '.', source_path: 'PLY_floor plan.dwg' }),
          },
        },
        {
          kind: 'tool' as const,
          title: '查状态',
          tool: {
            toolName: 'mcp__sketchup-mcp-server__get_project_state',
            argsJson: JSON.stringify({ project_path: '.' }),
          },
        },
      ],
    }
    const repaired = repairSketchUpCadPlan(coarseOnly, task)
    expect(repaired.steps).toHaveLength(4)
    expect(repaired.steps[0]?.tool?.toolName).toBe('bash')
    const command = JSON.parse(repaired.steps[0]!.tool!.argsJson).command as string
    expect(command).toContain('同一版图内按位置区分同名房间')
    expect(command).toContain('REQUESTED_SOURCE = "PLY_floor plan.dwg"')
    expect(command).not.toContain('已合并')
    expect(repaired.steps[1]?.tool?.toolName).toContain('import_floorplan_to_model')
    expect(repaired.steps[2]?.tool?.toolName).toContain('validate_import_source_constraints')
    expect(repaired.steps[3]?.tool?.toolName).toContain('review_import_stages')
    expect(
      repaired.steps.every((step) => !step.tool?.toolName.includes('execute_project_model')),
    ).toBe(true)
  })

  it('legacy buildSketchUpPhasedPlan still builds a template when called directly', () => {
    const root = mkdtempSync(join(tmpdir(), 'tm-su-room-'))
    vi.mocked(resolveTaskToolWorkingDirectory).mockReturnValue(root)
    const task = {
      id: '550e8400-e29b-41d4-a716-446655440099',
      workspaceId: '00000000-0000-0000-0000-000000000002',
      assistantId: 'assistant-1',
      workspaceRoot: root,
      metadata: {},
    }
    const plan = buildSketchUpPhasedPlan('在SU中建一个客厅空间', task)
    expect(plan).not.toBeNull()
    expect(
      plan!.steps.some((step) =>
        step.tool?.toolName.includes('build_and_execute_rectangular_space'),
      ),
    ).toBe(true)
  })

  it('normalizes stale organize args to force live grouping', () => {
    const plan = {
      goal: '在SU中建模',
      summary: 'phased',
      steps: [
        {
          kind: 'tool' as const,
          title: 'P1 桥接检查',
          tool: {
            toolName: 'mcp__sketchup-mcp-server__get_bridge_info',
            argsJson: '{}',
          },
        },
        {
          kind: 'tool' as const,
          title: 'P5 三级分组',
          tool: {
            toolName: 'mcp__sketchup-mcp-server__organize_project_entities',
            argsJson: JSON.stringify({ dry_run: true, force: false }),
          },
        },
      ],
    }
    const patched = patchSketchUpPlanToolArgs(plan)
    const organize = patched.steps.find((step) => step.title === 'P5 三级分组')
    const args = JSON.parse(organize?.tool?.argsJson ?? '{}') as Record<string, unknown>
    expect(args.force).toBe(true)
    expect(args.dry_run).toBe(false)
    expect(args.scheme).toBe('by_category')
    expect(args.use_scene_fallback).toBe(true)
  })

  it('does not inject P1–P8 when LLM returns a short SketchUp plan', () => {
    const plan = {
      goal: '在SU中建模',
      summary: 'llm',
      steps: [
        {
          kind: 'tool' as const,
          title: '检查桥接',
          tool: {
            toolName: 'mcp__sketchup-mcp-server__get_bridge_info',
            argsJson: '{}',
          },
        },
      ],
    }
    const task = {
      id: '550e8400-e29b-41d4-a716-446655440099',
      workspaceId: '00000000-0000-0000-0000-000000000002',
      assistantId: 'assistant-1',
      workspaceRoot: '/tmp',
      metadata: {},
    }
    const repaired = repairSketchUpCadPlan(plan, task)
    expect(repaired.steps).toHaveLength(1)
    expect(repaired.steps[0]?.title).toBe('检查桥接')
    expect(repaired.steps.some((step) => step.title === 'P5 三级分组')).toBe(false)
  })

  it('repairs illegal import_source_pipeline argsJson with spaced DWG path', () => {
    const plan = {
      goal: '将平面图导入 SU 并落模',
      steps: [
        {
          kind: 'tool' as const,
          title: '导入图纸',
          tool: {
            toolName: 'mcp__sketchup-mcp-server__import_source_pipeline',
            argsJson:
              '{project_path: ".", source_path: PLY_floor plan.dwg, import_id: import_001}',
          },
        },
      ],
    }
    const repaired = patchSketchUpPlanToolArgs(plan, {
      id: '550e8400-e29b-41d4-a716-446655440098',
      workspaceId: '00000000-0000-0000-0000-000000000002',
      assistantId: 'assistant-1',
      workspaceRoot: '/tmp',
      metadata: {},
    })
    const step = repaired.steps.find((s) =>
      s.tool?.toolName.includes('import_source_pipeline'),
    )
    expect(step).toBeTruthy()
    const args = JSON.parse(step!.tool!.argsJson) as Record<string, unknown>
    expect(args.source_path).toBe('PLY_floor plan.dwg')
    expect(args.project_path).toBe('.')
    expect(args.import_id).toBe('import_001')
  })

  it('strips import pipeline tools from branch-only plans', () => {
    const plan = {
      goal: '左移 100mm',
      steps: [
        {
          kind: 'tool' as const,
          title: '错误导入',
          tool: {
            toolName: 'mcp__sketchup-mcp-server__extract_floorplan_source',
            argsJson: JSON.stringify({ source_file: 'x.dxf' }),
          },
        },
        {
          kind: 'tool' as const,
          title: '平移',
          tool: {
            toolName: 'mcp__sketchup-mcp-server__move_entity',
            argsJson: JSON.stringify({
              entity_ids: ['__SELECTION__'],
              delta_x: 100,
              delta_y: 0,
              delta_z: 0,
            }),
          },
        },
      ],
    }
    const task = {
      id: '550e8400-e29b-41d4-a716-446655440099',
      workspaceId: '00000000-0000-0000-0000-000000000002',
      assistantId: 'assistant-1',
      workspaceRoot: '/tmp',
      metadata: { branchOnlyEdit: true },
    }
    const repaired = repairSketchUpCadPlan(plan, task)
    expect(repaired.steps.every((step) => !step.tool?.toolName.includes('extract_floorplan'))).toBe(
      true,
    )
    expect(repaired.steps.some((step) => step.tool?.toolName.includes('move_entity'))).toBe(true)
  })

  it('coerces cube/furniture goals away from room-shell plans', () => {
    const badCube = {
      goal: '创建一个边长1000mm的立方体',
      steps: [
        {
          kind: 'tool' as const,
          title: '建房间',
          tool: {
            toolName: 'mcp__sketchup-mcp-server__build_and_execute_rectangular_space',
            argsJson: JSON.stringify({ width: 1000, depth: 1000, height: 1000 }),
          },
        },
      ],
    }
    const cube = coerceSketchUpMisroutedPlan(badCube)
    expect(cube.steps[0]?.tool?.toolName).toContain('create_box')
    expect(cube.steps[0]?.tool?.toolName).not.toContain('build_and_execute')

    const badBed = {
      goal: '放一张床',
      steps: [
        {
          kind: 'tool' as const,
          title: '房间',
          tool: {
            toolName: 'mcp__sketchup-mcp-server__build_and_execute_rectangular_space',
            argsJson: '{}',
          },
        },
      ],
    }
    const bed = coerceSketchUpMisroutedPlan(badBed)
    expect(bed.steps.some((s) => s.tool?.toolName.includes('place_component'))).toBe(true)
  })

  it('keeps plain room goals off execute_project_model (no CAD replay)', () => {
    const poisoned = {
      goal: '建一个宽4000mm深5000mm高3000mm的矩形房间',
      steps: [
        {
          kind: 'tool' as const,
          title: '整户落模',
          tool: {
            toolName: 'mcp__sketchup-mcp-server__execute_project_model',
            argsJson: JSON.stringify({ project_path: '.', clean_before_execute: true }),
          },
        },
      ],
    }
    const coerced = coerceSketchUpMisroutedPlan(poisoned)
    expect(coerced.steps.some((s) => s.tool?.toolName.includes('execute_project_model'))).toBe(
      false,
    )
    expect(
      coerced.steps.some((s) =>
        s.tool?.toolName.includes('build_and_execute_rectangular_space'),
      ),
    ).toBe(true)

    const repaired = repairSketchUpCadPlan(poisoned)
    expect(repaired.steps.some((s) => s.tool?.toolName.includes('execute_project_model'))).toBe(
      false,
    )
    expect(
      repaired.steps.some((s) =>
        s.tool?.toolName.includes('build_and_execute_rectangular_space'),
      ),
    ).toBe(true)
  })

  it('detects continue-after-import goals and rewrites organize-first plans to execute', () => {
    expect(
      looksLikeSketchUpContinueExecuteGoal(
        '基于现有模型状态，执行结构化信息提取和建模的下一步操作',
      ),
    ).toBe(true)
    expect(looksLikeSketchUpContinueExecuteGoal('根据前序分析结果，执行模型落地操作')).toBe(true)
    expect(
      looksLikeSketchUpContinueExecuteGoal('根据矢量识别报告，确认分区版本P3并开始建模'),
    ).toBe(true)
    expect(looksLikeSketchUpContinueExecuteGoal('按解析结果、P3 建模')).toBe(true)
    expect(looksLikeSketchUpContinueExecuteGoal('确认，进行落模')).toBe(true)
    expect(
      looksLikeSketchUpContinueExecuteGoal('根据已确认的矢量平面图识别报告，执行项目模型落模'),
    ).toBe(true)
    expect(
      looksLikeSketchUpContinueExecuteGoal(
        '根据已确认的源文件信息，执行 SketchUp 导入流程并固化项目模型',
      ),
    ).toBe(true)
    expect(looksLikeSketchUpContinueExecuteGoal('确认')).toBe(true)
    expect(looksLikeSketchUpConfirmUtterance('确定')).toBe(true)
    expect(looksLikeSketchUpContinueExecuteGoal('确定')).toBe(true)
    expect(
      looksLikeSketchUpFloorplanParseOnlyGoal(
        '确认\n\n【前序分析摘要】\n### 图纸矢量识别（请确认）\n解析平面图',
      ),
    ).toBe(false)
    expect(
      looksLikeSketchUpContinueExecuteGoal(
        '将用户已确认的图纸解析结果转化为可用设计模型并执行项目',
      ),
    ).toBe(true)
    expect(looksLikeSketchUpContinueExecuteGoal('解析 PLY_floor plan.dwg 图纸，生成可用于建模的结构化信息报告')).toBe(
      false,
    )
    expect(looksLikeSketchUpGoal('根据前序分析结果，执行模型落地操作')).toBe(true)
    expect(looksLikeSketchUpGoal('进行下一阶段结构化信息提取和建模')).toBe(true)

    const root = mkdtempSync(join(tmpdir(), 'tm-su-continue-'))
    writeFileSync(
      join(root, 'design_model.json'),
      JSON.stringify({
        metadata: {
          execution_sync: { status: 'dirty', reason: 'floorplan_imported' },
        },
        spaces: {},
        walls: {},
        openings: {},
      }),
    )
    vi.mocked(resolveTaskToolWorkingDirectory).mockReturnValue(root)

    const task = {
      id: '550e8400-e29b-41d4-a716-446655440097',
      workspaceId: '00000000-0000-0000-0000-000000000002',
      assistantId: 'assistant-1',
      workspaceRoot: root,
      metadata: {},
    }
    const badPlan = {
      goal: '基于现有模型状态，执行结构化信息提取和建模的下一步操作',
      summary: 'llm',
      steps: [
        {
          kind: 'tool' as const,
          title: '检查当前设计项目的完整状态',
          tool: {
            toolName: 'mcp__sketchup-mcp-server__get_project_state',
            argsJson: JSON.stringify({ project_path: '.' }),
          },
        },
        {
          kind: 'tool' as const,
          title: '组织项目中的实体，为后续建模做准备',
          tool: {
            toolName: 'mcp__sketchup-mcp-server__organize_project_entities',
            argsJson: JSON.stringify({ project_path: '.' }),
          },
        },
      ],
    }

    const repaired = repairSketchUpCadPlan(badPlan, task)
    expect(
      repaired.steps.some((step) => step.tool?.toolName.includes('execute_project_model')),
    ).toBe(false)
    expect(
      repaired.steps.some((step) => step.tool?.toolName.includes('organize_project_entities')),
    ).toBe(true)

    const coerced = coerceSketchUpContinueExecutePlan(badPlan, badPlan.goal, task)
    expect(coerced.steps[0]?.tool?.toolName).toContain('execute_project_model')
  })

  it('keeps the planned import tool when vector walls already exist', () => {
    const root = mkdtempSync(join(tmpdir(), 'tm-su-stale-coarse-'))
    writeFileSync(join(root, 'PLY_floor plan.dwg'), 'dwg')
    mkdirSync(join(root, 'scripts/su_phases'), { recursive: true })
    writeFileSync(
      join(root, 'scripts/su_phases/source_interpretation.json'),
      JSON.stringify({
        version: '1.0',
        scale: { width: 12000, depth: 9000 },
        walls: Array.from({ length: 24 }, (_, i) => ({
          wall_id: `w${i}`,
          path: [
            [0, i * 100, 0],
            [1000, i * 100, 0],
          ],
        })),
      }),
    )
    writeFileSync(
      join(root, 'design_model.json'),
      JSON.stringify({
        version: '1.0',
        project_name: 'stale',
        spaces: {
          import_001_space_001: {
            type: 'other',
            source: {
              assumptions: [
                'Generated from the product\'s coarse deterministic extraction handoff.',
                'No source-verified wall, opening, or room geometry was available.',
                'Scale estimated as 6000 mm by 4000 mm.',
              ],
            },
          },
        },
        walls: {
          import_001_wall_south: { path: [[0, 0, 0], [6000, 0, 0]] },
          import_001_wall_east: { path: [[6000, 0, 0], [6000, 4000, 0]] },
          import_001_wall_north: { path: [[6000, 4000, 0], [0, 4000, 0]] },
          import_001_wall_west: { path: [[0, 4000, 0], [0, 0, 0]] },
        },
        openings: {},
        import_sessions: {
          import_001: { scale: { width: 6000, depth: 4000 } },
        },
        metadata: {
          execution_sync: { status: 'synced', source: 'execute_project_execution_plan' },
        },
      }),
    )
    vi.mocked(resolveTaskToolWorkingDirectory).mockReturnValue(root)
    const task = {
      id: '550e8400-e29b-41d4-a716-446655440094',
      workspaceId: '00000000-0000-0000-0000-000000000002',
      assistantId: 'assistant-1',
      workspaceRoot: root,
      metadata: {},
    }
    const repaired = repairSketchUpCadPlan(
      {
        goal: '按解析结果、P3 建模',
        summary: 'llm',
        steps: [
          {
            kind: 'tool' as const,
            title: '导入',
            tool: {
              toolName: 'mcp__sketchup-mcp-server__import_source_pipeline',
              argsJson: JSON.stringify({
                project_path: '.',
                source_path: 'PLY_floor plan.dwg',
              }),
            },
          },
          {
            kind: 'tool' as const,
            title: '落模',
            tool: {
              toolName: 'mcp__sketchup-mcp-server__execute_project_model',
              argsJson: JSON.stringify({ project_path: '.' }),
            },
          },
        ],
      },
      task,
    )
    expect(
      repaired.steps.some((s) => s.tool?.toolName.includes('import_source_pipeline')),
    ).toBe(true)
    expect(
      repaired.steps.every((s) => !s.tool?.toolName.includes('import_floorplan_to_model')),
    ).toBe(true)
    const executed = repaired.steps.find((s) => s.tool?.toolName.includes('execute_project_model'))
    expect(executed).toBeTruthy()
  })

  it('does not swap import_source_pipeline for import_floorplan_to_model', () => {
    const root = mkdtempSync(join(tmpdir(), 'tm-su-vector-walls-'))
    writeFileSync(join(root, 'PLY_floor plan.dwg'), 'dwg')
    mkdirSync(join(root, 'scripts/su_phases'), { recursive: true })
    writeFileSync(
      join(root, 'scripts/su_phases/source_interpretation.json'),
      JSON.stringify({
        version: '1.0',
        scale: { width: 8000, depth: 6000 },
        walls: Array.from({ length: 8 }, (_, i) => ({
          wall_id: `w${i}`,
          path: [
            [0, i * 100, 0],
            [1000, i * 100, 0],
          ],
        })),
        space_candidates: [{ space_id: 'import_001_space_001' }],
      }),
    )
    vi.mocked(resolveTaskToolWorkingDirectory).mockReturnValue(root)
    const task = {
      id: '550e8400-e29b-41d4-a716-446655440093',
      workspaceId: '00000000-0000-0000-0000-000000000002',
      assistantId: 'assistant-1',
      workspaceRoot: root,
      metadata: {},
    }
    const repaired = repairSketchUpCadPlan(
      {
        goal: '按解析结果、P3 建模',
        summary: 'llm',
        steps: [
          {
            kind: 'tool' as const,
            title: '导入',
            tool: {
              toolName: 'mcp__sketchup-mcp-server__import_source_pipeline',
              argsJson: JSON.stringify({ project_path: '.' }),
            },
          },
        ],
      },
      task,
    )
    const imported = repaired.steps.find((s) => s.tool?.toolName.includes('import_source_pipeline'))
    expect(imported).toBeTruthy()
    const args = JSON.parse(imported!.tool!.argsJson) as Record<string, unknown>
    expect(args.source_path).toBe('PLY_floor plan.dwg')
    expect(
      repaired.steps.every((s) => !s.tool?.toolName.includes('import_floorplan_to_model')),
    ).toBe(true)
  })

  it('reorders import→organize→execute to import→execute→organize', () => {
    const root = mkdtempSync(join(tmpdir(), 'tm-su-order-'))
    writeFileSync(join(root, 'PLY_floor plan.dwg'), 'dwg')
    vi.mocked(resolveTaskToolWorkingDirectory).mockReturnValue(root)
    const task = {
      id: '550e8400-e29b-41d4-a716-446655440092',
      workspaceId: '00000000-0000-0000-0000-000000000002',
      assistantId: 'assistant-1',
      workspaceRoot: root,
      metadata: {},
    }
    const badOrder = {
      goal: '根据解析结果，启动 SketchUp 项目导入、组织实体并执行模型构建',
      summary: 'llm',
      steps: [
        {
          kind: 'tool' as const,
          title: '初始化设计项目',
          tool: {
            toolName: 'mcp__sketchup-mcp-server__init_design_project',
            argsJson: JSON.stringify({ project_path: '.' }),
          },
        },
        {
          kind: 'tool' as const,
          title: '导入',
          tool: {
            toolName: 'mcp__sketchup-mcp-server__import_source_pipeline',
            argsJson: JSON.stringify({ project_path: '.', source_path: 'PLY_floor plan.dwg' }),
          },
        },
        {
          kind: 'tool' as const,
          title: '组织',
          tool: {
            toolName: 'mcp__sketchup-mcp-server__organize_project_entities',
            argsJson: JSON.stringify({ project_path: '.' }),
          },
        },
        {
          kind: 'tool' as const,
          title: '落模',
          tool: {
            toolName: 'mcp__sketchup-mcp-server__execute_project_model',
            argsJson: JSON.stringify({ project_path: '.' }),
          },
        },
      ],
    }
    const repaired = repairSketchUpCadPlan(badOrder, task)
    const importIdx = repaired.steps.findIndex(
      (s) =>
        s.tool?.toolName.includes('import_source_pipeline') ||
        s.tool?.toolName.includes('import_floorplan_to_model'),
    )
    const executeIdx = repaired.steps.findIndex((s) =>
      s.tool?.toolName.includes('execute_project_model'),
    )
    const organizeIdx = repaired.steps.findIndex((s) =>
      s.tool?.toolName.includes('organize_project_entities'),
    )
    expect(importIdx).toBeGreaterThanOrEqual(0)
    expect(executeIdx).toBeGreaterThan(importIdx)
    expect(organizeIdx).toBeGreaterThan(executeIdx)
  })

  it('rebuilds import→execute when design_model.json is missing on continue', () => {
    const root = mkdtempSync(join(tmpdir(), 'tm-su-missing-dm-'))
    writeFileSync(join(root, 'PLY_floor plan.dwg'), 'dwg')
    vi.mocked(resolveTaskToolWorkingDirectory).mockReturnValue(root)

    const task = {
      id: '550e8400-e29b-41d4-a716-446655440091',
      workspaceId: '00000000-0000-0000-0000-000000000002',
      assistantId: 'assistant-1',
      workspaceRoot: root,
      metadata: {},
    }
    const poisoned = {
      goal: '按解析结果、P3 建模',
      summary: 'llm',
      steps: [
        {
          kind: 'tool' as const,
          title: '导入',
          tool: {
            toolName: 'mcp__sketchup-mcp-server__import_source_pipeline',
            argsJson: JSON.stringify({ project_path: '.', source_path: 'PLY_floor plan.dwg' }),
          },
        },
        {
          kind: 'tool' as const,
          title: '落模',
          tool: {
            toolName: 'mcp__sketchup-mcp-server__execute_project_model',
            argsJson: JSON.stringify({ project_path: '.' }),
          },
        },
        {
          kind: 'tool' as const,
          title: '分组',
          tool: {
            toolName: 'mcp__sketchup-mcp-server__organize_project_entities',
            argsJson: JSON.stringify({ project_path: '.', use_scene_fallback: true }),
          },
        },
      ],
    }
    const repaired = repairSketchUpCadPlan(poisoned, task)
    const importIdx = repaired.steps.findIndex(
      (s) =>
        s.tool?.toolName.includes('import_source_pipeline') ||
        s.tool?.toolName.includes('import_floorplan_to_model'),
    )
    const executeIdx = repaired.steps.findIndex((s) =>
      s.tool?.toolName.includes('execute_project_model'),
    )
    const organizeIdx = repaired.steps.findIndex((s) =>
      s.tool?.toolName.includes('organize_project_entities'),
    )
    expect(importIdx).toBeGreaterThanOrEqual(0)
    expect(executeIdx).toBeGreaterThan(importIdx)
    if (organizeIdx >= 0) expect(organizeIdx).toBeGreaterThan(executeIdx)
    const importArgs = JSON.parse(repaired.steps[importIdx]!.tool!.argsJson) as Record<
      string,
      unknown
    >
    expect(importArgs.source_path === 'PLY_floor plan.dwg' || importArgs.import_id).toBeTruthy()
  })

  it('does not re-parse when vector walls already exist and user asks to model P3', () => {
    const root = mkdtempSync(join(tmpdir(), 'tm-su-confirm-model-'))
    writeFileSync(join(root, 'PLY_floor plan.dwg'), 'dwg')
    mkdirSync(join(root, 'scripts/su_phases'), { recursive: true })
    writeFileSync(
      join(root, 'scripts/su_phases/floorplan_parse_report.md'),
      '# report\n\n面积 75.83㎡\n净高 2500\nP3 分区确认\n'.padEnd(80, ' '),
    )
    writeFileSync(
      join(root, 'scripts/su_phases/source_interpretation.json'),
      JSON.stringify({
        version: '1.0',
        scale: { width: 8000, depth: 6000 },
        walls: Array.from({ length: 8 }, (_, i) => ({
          wall_id: `w${i}`,
          path: [
            [0, i * 100, 0],
            [1000, i * 100, 0],
          ],
        })),
      }),
    )
    vi.mocked(resolveTaskToolWorkingDirectory).mockReturnValue(root)

    const task = {
      id: '550e8400-e29b-41d4-a716-446655440098',
      workspaceId: '00000000-0000-0000-0000-000000000002',
      assistantId: 'assistant-1',
      workspaceRoot: root,
      metadata: {},
    }
    const goal =
      '按解析结果、P3 建模\n\n【前序分析摘要】\n已解析平面图图纸并写出识别报告，请确认后建模'
    const llmReparse = {
      goal,
      summary: 'llm wants another report',
      steps: [
        {
          kind: 'tool' as const,
          title: '再识别一遍',
          tool: {
            toolName: 'bash',
            argsJson: JSON.stringify({
              command: 'python3 - <<\'PY\'\n# floorplan_parse_report.md\nimport ezdxf\nPY',
            }),
          },
        },
      ],
    }

    const repaired = repairSketchUpCadPlan(llmReparse, task)
    expect(repaired.steps).toHaveLength(1)
    expect(repaired.steps[0]?.tool?.toolName).toBe('bash')
    expect(
      repaired.steps.some((step) => step.tool?.toolName.includes('execute_project_model')),
    ).toBe(false)
  })

  it('fills generate_source_interpretation args and skips it once walls exist', () => {
    const bare = patchSketchUpPlanToolArgs({
      goal: '确认',
      steps: [
        {
          kind: 'tool',
          title: '解释',
          tool: {
            toolName: 'mcp__sketchup-mcp-server__generate_source_interpretation',
            argsJson: '{}',
          },
        },
      ],
    })
    const args = JSON.parse(bare.steps[0]!.tool!.argsJson) as Record<string, unknown>
    expect(args.project_path).toBe('.')
    expect(args.import_id).toBe('import_001')

    const root = mkdtempSync(join(tmpdir(), 'tm-su-interp-'))
    mkdirSync(join(root, 'scripts/su_phases'), { recursive: true })
    writeFileSync(
      join(root, 'scripts/su_phases/source_interpretation.json'),
      JSON.stringify({
        walls: [
          { path: [[0, 0, 0], [1000, 0, 0]] },
          { path: [[1000, 0, 0], [1000, 1000, 0]] },
          { path: [[1000, 1000, 0], [0, 1000, 0]] },
          { path: [[0, 1000, 0], [0, 0, 0]] },
        ],
        scale: { width: 1000, depth: 1000 },
      }),
    )
    vi.mocked(resolveTaskToolWorkingDirectory).mockReturnValue(root)
    const task = {
      id: '550e8400-e29b-41d4-a716-446655440111',
      workspaceId: '00000000-0000-0000-0000-000000000002',
      assistantId: 'assistant-1',
      workspaceRoot: root,
      metadata: {},
    }
    const repaired = repairSketchUpCadPlan(
      {
        goal: '根据已确认的源文件信息，执行 SketchUp 导入流程并固化项目模型',
        steps: [
          {
            kind: 'tool',
            title: '导入',
            tool: {
              toolName: 'mcp__sketchup-mcp-server__import_source_pipeline',
              argsJson: JSON.stringify({ project_path: '.' }),
            },
          },
          {
            kind: 'tool',
            title: '更细解释',
            tool: {
              toolName: 'mcp__sketchup-mcp-server__generate_source_interpretation',
              argsJson: '{}',
            },
          },
          {
            kind: 'tool',
            title: '粗壳',
            tool: {
              toolName: 'mcp__sketchup-mcp-server__build_and_execute_rectangular_space',
              argsJson: JSON.stringify({ project_path: '.' }),
            },
          },
        ],
      },
      task,
    )
    const names = repaired.steps.map((step) => step.tool?.toolName ?? '')
    expect(names.some((name) => name.includes('generate_source_interpretation'))).toBe(false)
    expect(names.some((name) => name.includes('build_and_execute_rectangular_space'))).toBe(false)
    expect(names.some((name) => name.includes('execute_project_model'))).toBe(true)
  })

  it('inserts落模 when the user confirmed and the plan only imported and grouped', () => {
    const plan = {
      goal: '根据已确认的矢量平面图识别报告，执行项目模型落模',
      steps: [
        {
          kind: 'tool' as const,
          title: '导入源文件并准备模型',
          tool: {
            toolName: 'mcp__sketchup-mcp-server__import_source_pipeline',
            argsJson: JSON.stringify({ project_path: '.' }),
          },
        },
        {
          kind: 'tool' as const,
          title: '组织和验证导入实体',
          tool: {
            toolName: 'mcp__sketchup-mcp-server__organize_project_entities',
            argsJson: JSON.stringify({ project_path: '.' }),
          },
        },
      ],
    }
    const repaired = repairSketchUpCadPlan(plan)
    const names = repaired.steps.map((step) => step.tool?.toolName ?? '')
    const executeIdx = names.findIndex((name) => name.includes('execute_project_model'))
    const organizeIdx = names.findIndex((name) => name.includes('organize_project_entities'))
    expect(executeIdx).toBeGreaterThanOrEqual(0)
    expect(executeIdx).toBeLessThan(organizeIdx)
  })

  it('strips落模 until the user confirms a floorplan report', () => {
    const plan = {
      goal: '按平面图在SU中建模',
      steps: [
        {
          kind: 'tool' as const,
          title: '落模',
          tool: {
            toolName: 'mcp__sketchup-mcp-server__execute_project_model',
            argsJson: JSON.stringify({ project_path: '.' }),
          },
        },
        {
          kind: 'tool' as const,
          title: '房间壳',
          tool: {
            toolName: 'mcp__sketchup-mcp-server__build_and_execute_rectangular_space',
            argsJson: '{}',
          },
        },
        {
          kind: 'tool' as const,
          title: '看场景',
          tool: {
            toolName: 'mcp__sketchup-mcp-server__get_scene_info',
            argsJson: '{}',
          },
        },
      ],
    }
    const repaired = repairSketchUpCadPlan(plan)
    expect(
      repaired.steps.every(
        (step) =>
          !step.tool?.toolName.includes('execute_project_model') &&
          !step.tool?.toolName.includes('build_and_execute_rectangular_space'),
      ),
    ).toBe(true)
    expect(repaired.steps.some((step) => step.tool?.toolName.includes('get_scene_info'))).toBe(true)
  })

  it('inserts execute before organize-only 继续落模 plans', () => {
    const plan = {
      goal: '根据已确认的矢量设计模型，执行完整的项目落模和实体组织',
      steps: [
        {
          kind: 'tool' as const,
          title: '整理和组织落模后的项目实体',
          tool: {
            toolName: 'mcp__sketchup-mcp-server__organize_project_entities',
            argsJson: JSON.stringify({ project_path: '.' }),
          },
        },
        {
          kind: 'tool' as const,
          title: '获取最终场景信息以进行验收检查',
          tool: {
            toolName: 'mcp__sketchup-mcp-server__get_scene_info',
            argsJson: '{}',
          },
        },
      ],
    }
    const repaired = repairSketchUpCadPlan(plan)
    const names = repaired.steps.map((step) => step.tool?.toolName ?? '')
    const executeIdx = names.findIndex((name) => name.includes('execute_project_model'))
    const organizeIdx = names.findIndex((name) => name.includes('organize_project_entities'))
    expect(executeIdx).toBeGreaterThanOrEqual(0)
    expect(executeIdx).toBeLessThan(organizeIdx)
  })

  it('rebuilds execute when continue repair starts from an empty retry plan', () => {
    const repaired = repairSketchUpCadPlan({
      goal: '根据已确认的矢量设计模型，执行完整的项目落模和实体组织',
      summary: 'continue',
      steps: [],
    })
    expect(repaired.steps.some((step) => step.tool?.toolName.includes('execute_project_model'))).toBe(
      true,
    )
  })

  it('loads the floorplan parser on the system python3 used by bash steps', () => {
    const script = readFileSync(join(__dirname, 'floorplan-vector-parse.py'), 'utf8')
    execFileSync(
      'python3',
      [
        '-c',
        'import sys; ns={"__name__":"floorplan_parse_probe"}; exec(compile(sys.stdin.read(), "floorplan-vector-parse.py", "exec"), ns)',
      ],
      { input: script, encoding: 'utf8' },
    )
  })
})


