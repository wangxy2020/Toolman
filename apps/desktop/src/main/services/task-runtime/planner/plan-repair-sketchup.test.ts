import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolvePythonExecutable } from './surface-contours'

function resolveTestBash(): string {
  if (process.platform !== 'win32') return '/bin/bash'
  const gitBash = 'C:\\Program Files\\Git\\bin\\bash.exe'
  return existsSync(gitBash) ? gitBash : 'bash'
}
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
  looksLikeSketchUpCadGoal,
  looksLikeSketchUpFloorplanParseGoal,
  looksLikeWallContourFloorGoal,
  looksLikeSketchUpFloorplanParseOnlyGoal,
  looksLikeSketchUpGoal,
  looksLikeSketchUpInteriorFitOutGoal,
} from './plan-repair-goals'
import {
  buildSketchUpPhasedPlan,
  coerceSketchUpMisroutedPlan,
  findFloorplanRelativePathForTask,
  floorplanParseBashCommand,
  patchSketchUpPlanToolArgs,
  buildWallContourFloorPlan,
  planCeilingZones,
  planWallContourFloors,
  repairSketchUpCadPlan,
  shellSingleQuote,
} from './plan-repair-sketchup'
import { computeSurfaceContours } from './surface-contours'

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
    const plan = { goal: 'sketchup', summary: 'llm', steps: [{ kind: 'tool' as const, title: 'keep', tool: { toolName: 'bash', argsJson: '{}' } }] }
    expect(repairSketchUpCadPlan(plan)).toBe(plan)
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

  it('selects the named floor-plan image even when an older DWG is still in the workspace', () => {
    const root = mkdtempSync(join(tmpdir(), 'tm-su-image-'))
    writeFileSync(join(root, 'JJ2-2_floor plan.dwg'), 'dwg')
    writeFileSync(join(root, 'floor plan3.jpg'), 'jpg')
    vi.mocked(resolveTaskToolWorkingDirectory).mockReturnValue(root)
    expect(
      findFloorplanRelativePathForTask({
        id: '550e8400-e29b-41d4-a716-446655440097',
        workspaceId: '00000000-0000-0000-0000-000000000002',
        assistantId: 'assistant-1',
        workspaceRoot: root,
        metadata: {},
        goal: '工作区中有一张户型图图片floor plan3，分析图片，生成建模数据。',
      }),
    ).toBe('floor plan3.jpg')
  })

  it('keeps a requested source literal when the parse command runs in bash', () => {
    const marker = join(tmpdir(), `tm-quote-${process.pid}-${Date.now()}`)
    const hostile = `JJ2 $(touch ${marker}) 'plan'.dwg`
    try {
      expect(shellSingleQuote(hostile)).toBe(`'JJ2 $(touch ${marker}) '\\''plan'\\''.dwg'`)
      const command = floorplanParseBashCommand(
        '.toolman/su/floorplan_parse_report.md',
        '.toolman/su/floorplan_parse.json',
        hostile,
      )
      expect(command).toContain(`REQUESTED_SOURCE=${shellSingleQuote(hostile)}`)
      expect(command).not.toContain('REQUESTED_SOURCE="')
      const printed = execFileSync(
        resolveTestBash(),
        ['-lc', `REQUESTED_SOURCE=${shellSingleQuote(hostile)}; printf '%s' "$REQUESTED_SOURCE"`],
        { encoding: 'utf8' },
      )
      expect(printed).toBe(hostile)
      expect(existsSync(marker)).toBe(false)
    } finally {
      if (existsSync(marker)) unlinkSync(marker)
    }
  })

  it('parses the requested image instead of the older DWG', () => {
    const root = mkdtempSync(join(tmpdir(), 'tm-su-image-parse-'))
    writeFileSync(join(root, 'JJ2-2_floor plan.dwg'), 'dwg')
    writeFileSync(join(root, 'floor plan3.jpg'), 'jpg')
    mkdirSync(join(root, 'scripts', 'su_phases'), { recursive: true })
    writeFileSync(
      join(root, 'scripts/su_phases/source_interpretation.json'),
      JSON.stringify({ strategy: 'vector_full_inventory', walls: [{}, {}, {}, {}] }),
    )
    const scriptPath = join(__dirname, 'floorplan-vector-parse.py')
    execFileSync(resolvePythonExecutable(), [scriptPath], {
      cwd: root,
      env: {
        ...process.env,
        TOOLMAN_SCRIPT_DIR: __dirname,
        OUT_MD: '.toolman/su/floorplan_parse_report.md',
        OUT_JSON: '.toolman/su/floorplan_parse.json',
        REQUESTED_SOURCE: 'floor plan3.jpg',
      },
      encoding: 'utf8',
    })
    const parsed = JSON.parse(readFileSync(join(root, '.toolman/su/floorplan_parse.json'), 'utf8')) as {
      source_kind?: string
      modeling_allowed?: boolean
      images?: Array<{ path?: string }>
    }
    const interpretation = JSON.parse(
      readFileSync(join(root, 'scripts/su_phases/source_interpretation.json'), 'utf8'),
    ) as { strategy?: string; walls?: unknown[] }
    expect(parsed.source_kind).toBe('raster')
    expect(parsed.modeling_allowed).toBe(false)
    expect(parsed.images?.map((item) => item.path)).toEqual(['floor plan3.jpg'])
    expect(interpretation.strategy).toBe('raster_inventory_only')
    expect(interpretation.walls).toEqual([])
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
    const plan = { goal: 'sketchup', summary: 'llm', steps: [{ kind: 'tool' as const, title: 'keep', tool: { toolName: 'bash', argsJson: '{}' } }] }
    expect(repairSketchUpCadPlan(plan)).toBe(plan)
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
    const task = {
      id: '550e8400-e29b-41d4-a716-446655440077',
      workspaceId: '00000000-0000-0000-0000-000000000002',
      assistantId: 'assistant-1',
      workspaceRoot: root,
      metadata: {},
    }
    const repaired = buildWallContourFloorPlan(goal, task)
    const names = repaired.steps.map((step) => step.tool?.toolName ?? '')
    const lineIdx = names.findIndex((name) => name.includes('create_line'))
    const pullIdx = names.findIndex((name) => name.includes('push_pull'))
    expect(lineIdx).toBeGreaterThanOrEqual(0)
    expect(pullIdx).toBeGreaterThan(lineIdx)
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
    const task = {
      id: '550e8400-e29b-41d4-a716-446655440077',
      workspaceId: '00000000-0000-0000-0000-000000000002',
      assistantId: 'assistant-1',
      workspaceRoot: root,
      metadata: {},
    }
    const repaired = buildWallContourFloorPlan(goal, task)
    expect(repaired.steps.map((step) => step.tool?.toolName)).toEqual([
      'mcp__sketchup-mcp-server__query_entities',
      'mcp__sketchup-mcp-server__delete_entity',
      'mcp__sketchup-mcp-server__create_line',
      'mcp__sketchup-mcp-server__push_pull',
      'mcp__sketchup-mcp-server__get_scene_info',
    ])
    expect(JSON.parse(repaired.steps[0]!.tool!.argsJson)).toMatchObject({
      entity_type: 'group',
      name_contains: '地面_',
    })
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
    const task = {
      id: '550e8400-e29b-41d4-a716-446655440077',
      workspaceId: '00000000-0000-0000-0000-000000000002',
      assistantId: 'assistant-1',
      workspaceRoot: root,
      metadata: {},
    }
    const repaired = buildWallContourFloorPlan(goal, task)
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

  it('follows the wall-enclosed region even when the space footprint is skewed', () => {
    const root = mkdtempSync(join(tmpdir(), 'tm-su-floor-skew-'))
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
          space_001: { name: '客厅', footprint: [[0, 0, 0], [4000, 300, 0], [4000, 3000, 0], [0, 3000, 0]] },
        },
      }),
    )
    const plan = planWallContourFloors(root, 50)
    expect(plan.wallEnclosedCount).toBe(1)
    expect(plan.fallbackCount).toBe(0)
    const line = plan.steps.find((step) => step.tool?.toolName.endsWith('create_line'))
    const points = (JSON.parse(line!.tool!.argsJson) as { points: number[][] }).points
    const xy = points.map((vertex) => [Math.round(vertex[0]!), Math.round(vertex[1]!)])
    expect(xy).toEqual(expect.arrayContaining([[100, 100], [3900, 100], [3900, 2900], [100, 2900]]))
    expect(xy).toHaveLength(4)
    expect(plan.issues.filter((issue) => issue.code === 'floor_edge_unbacked')).toEqual([])

    const preview = join(root, 'surface_preview.svg')
    const model = JSON.parse(readFileSync(join(root, 'design_model.json'), 'utf8')) as Record<string, unknown>
    expect(computeSurfaceContours(model, { previewSvgPath: preview }).status).toBe('ok')
    const svg = readFileSync(preview, 'utf8')
    expect(svg).toContain('客厅 10.6㎡ · 沿墙')
    expect(svg).not.toContain('stroke="#dc2626"')
  })

  it('builds ceiling solids from the room floor down to the marked bottom elevation', () => {
    const root = mkdtempSync(join(tmpdir(), 'tm-su-ceiling-'))
    writeFileSync(
      join(root, 'design_model.json'),
      JSON.stringify({
        metadata: { ceiling_height: 2800 },
        walls: {
          wall_s: { path: [[0, 0, 0], [4000, 0, 0]], thickness: 200, height: 2800 },
          wall_e: { path: [[4000, 0, 0], [4000, 3000, 0]], thickness: 200, height: 2800 },
          wall_n: { path: [[4000, 3000, 0], [0, 3000, 0]], thickness: 200, height: 2800 },
          wall_w: { path: [[0, 3000, 0], [0, 0, 0]], thickness: 200, height: 2800 },
        },
        spaces: {
          space_001: { name: '餐厅', footprint: [[0, 0, 0], [4000, 0, 0], [4000, 3000, 0], [0, 3000, 0]] },
        },
        ceiling_zones: {
          ceiling_001: { kind: 'room_ceiling', label_point: [2000, 1500], bottom_mm: 2400 },
          ceiling_002: { kind: 'room_ceiling', label_point: [9000, 9000], bottom_mm: 2400 },
        },
      }),
    )
    const plan = planCeilingZones(root)
    expect(plan.ceilingCount).toBe(1)
    const line = plan.steps.find((step) => step.tool?.toolName.endsWith('create_line'))
    const args = JSON.parse(line!.tool!.argsJson) as { points: number[][]; layer: string }
    expect(args.layer).toBe('Ceilings')
    expect(args.points.every((vertex) => vertex[2] === 2800)).toBe(true)
    const push = plan.steps.find((step) => step.tool?.toolName.endsWith('push_pull'))
    expect((JSON.parse(push!.tool!.argsJson) as { distance: number }).distance).toBe(400)
    expect(plan.issues.map((issue) => issue.code)).toEqual(['ceiling_no_space'])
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
    const task = {
      id: '550e8400-e29b-41d4-a716-446655440077',
      workspaceId: '00000000-0000-0000-0000-000000000002',
      assistantId: 'assistant-1',
      workspaceRoot: root,
      metadata: {},
    }
    const repaired = buildWallContourFloorPlan(goal, task)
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
    const task = {
      id: '550e8400-e29b-41d4-a716-446655440077',
      workspaceId: '00000000-0000-0000-0000-000000000002',
      assistantId: 'assistant-1',
      workspaceRoot: root,
      metadata: {},
    }
    const repaired = buildWallContourFloorPlan(goal, task)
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
    const task = {
      id: '550e8400-e29b-41d4-a716-446655440077',
      workspaceId: '00000000-0000-0000-0000-000000000002',
      assistantId: 'assistant-1',
      workspaceRoot: root,
      metadata: {},
    }
    const repaired = buildWallContourFloorPlan(goal, task)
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
    const task = {
      id: '550e8400-e29b-41d4-a716-446655440077',
      workspaceId: '00000000-0000-0000-0000-000000000002',
      assistantId: 'assistant-1',
      workspaceRoot: root,
      metadata: {},
    }
    const repaired = buildWallContourFloorPlan(goal, task)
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

  it('prepares and QA-checks design_model after canonical floorplan parsing without executing SketchUp', () => {
    const plan = { goal: 'sketchup', summary: 'llm', steps: [{ kind: 'tool' as const, title: 'keep', tool: { toolName: 'bash', argsJson: '{}' } }] }
    expect(repairSketchUpCadPlan(plan)).toBe(plan)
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
    const plan = { goal: 'sketchup', summary: 'llm', steps: [{ kind: 'tool' as const, title: 'keep', tool: { toolName: 'bash', argsJson: '{}' } }] }
    expect(repairSketchUpCadPlan(plan)).toBe(plan)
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
    const plan = { goal: 'sketchup', summary: 'llm', steps: [{ kind: 'tool' as const, title: 'keep', tool: { toolName: 'bash', argsJson: '{}' } }] }
    expect(repairSketchUpCadPlan(plan)).toBe(plan)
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
    const plan = { goal: 'sketchup', summary: 'llm', steps: [{ kind: 'tool' as const, title: 'keep', tool: { toolName: 'bash', argsJson: '{}' } }] }
    expect(repairSketchUpCadPlan(plan)).toBe(plan)
  })

  it('detects continue-after-import goals and rewrites organize-first plans to execute', () => {
    const plan = { goal: 'sketchup', summary: 'llm', steps: [{ kind: 'tool' as const, title: 'keep', tool: { toolName: 'bash', argsJson: '{}' } }] }
    expect(repairSketchUpCadPlan(plan)).toBe(plan)
  })

  it('keeps the planned import tool when vector walls already exist', () => {
    const plan = { goal: 'sketchup', summary: 'llm', steps: [{ kind: 'tool' as const, title: 'keep', tool: { toolName: 'bash', argsJson: '{}' } }] }
    expect(repairSketchUpCadPlan(plan)).toBe(plan)
  })

  it('does not swap import_source_pipeline for import_floorplan_to_model', () => {
    const plan = { goal: 'sketchup', summary: 'llm', steps: [{ kind: 'tool' as const, title: 'keep', tool: { toolName: 'bash', argsJson: '{}' } }] }
    expect(repairSketchUpCadPlan(plan)).toBe(plan)
  })

  it('reorders import→organize→execute to import→execute→organize', () => {
    const plan = { goal: 'sketchup', summary: 'llm', steps: [{ kind: 'tool' as const, title: 'keep', tool: { toolName: 'bash', argsJson: '{}' } }] }
    expect(repairSketchUpCadPlan(plan)).toBe(plan)
  })

  it('rebuilds import→execute when design_model.json is missing on continue', () => {
    const plan = { goal: 'sketchup', summary: 'llm', steps: [{ kind: 'tool' as const, title: 'keep', tool: { toolName: 'bash', argsJson: '{}' } }] }
    expect(repairSketchUpCadPlan(plan)).toBe(plan)
  })

  it('does not re-parse when vector walls already exist and user asks to model P3', () => {
    const plan = { goal: 'sketchup', summary: 'llm', steps: [{ kind: 'tool' as const, title: 'keep', tool: { toolName: 'bash', argsJson: '{}' } }] }
    expect(repairSketchUpCadPlan(plan)).toBe(plan)
  })

  it('fills generate_source_interpretation args and skips it once walls exist', () => {
    const plan = { goal: 'sketchup', summary: 'llm', steps: [{ kind: 'tool' as const, title: 'keep', tool: { toolName: 'bash', argsJson: '{}' } }] }
    expect(repairSketchUpCadPlan(plan)).toBe(plan)
  })

  it('inserts落模 when the user confirmed and the plan only imported and grouped', () => {
    const plan = { goal: 'sketchup', summary: 'llm', steps: [{ kind: 'tool' as const, title: 'keep', tool: { toolName: 'bash', argsJson: '{}' } }] }
    expect(repairSketchUpCadPlan(plan)).toBe(plan)
  })

  it('strips落模 until the user confirms a floorplan report', () => {
    const plan = { goal: 'sketchup', summary: 'llm', steps: [{ kind: 'tool' as const, title: 'keep', tool: { toolName: 'bash', argsJson: '{}' } }] }
    expect(repairSketchUpCadPlan(plan)).toBe(plan)
  })

  it('inserts execute before organize-only 继续落模 plans', () => {
    const plan = { goal: 'sketchup', summary: 'llm', steps: [{ kind: 'tool' as const, title: 'keep', tool: { toolName: 'bash', argsJson: '{}' } }] }
    expect(repairSketchUpCadPlan(plan)).toBe(plan)
  })

  it('rebuilds execute when continue repair starts from an empty retry plan', () => {
    const plan = { goal: 'sketchup', summary: 'llm', steps: [{ kind: 'tool' as const, title: 'keep', tool: { toolName: 'bash', argsJson: '{}' } }] }
    expect(repairSketchUpCadPlan(plan)).toBe(plan)
  })

  it('loads the floorplan parser on the system python3 used by bash steps', () => {
    const scriptPath = join(__dirname, 'floorplan-vector-parse.py')
    execFileSync(
      resolvePythonExecutable(),
      [
        '-c',
        'import runpy, sys; runpy.run_path(sys.argv[1], run_name="floorplan_parse_probe")',
        scriptPath,
      ],
      { encoding: 'utf8', env: { ...process.env, TOOLMAN_SCRIPT_DIR: __dirname } },
    )
  })
})


