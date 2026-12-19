import {
  execFileSync,
} from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import {
  tmpdir,
} from 'node:os'
import {
  join,
} from 'node:path'
import {
  resolvePythonExecutable,
} from './surface-contours'

function resolveTestBash(): string {
  if (process.platform !== 'win32') return '/bin/bash'
  const gitBash = 'C:\\Program Files\\Git\\bin\\bash.exe'
  return existsSync(gitBash) ? gitBash : 'bash'
}
import {
  describe,
  expect,
  it,
  vi,
} from 'vitest'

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

import {
  resolveTaskToolWorkingDirectory,
} from '../task-workspace.service'
import {
  findFloorplanRelativePathForTask,
  resolveFloorplanParseSource,
  floorplanParseBashCommand,
  planCeilingZones,
  planWallContourFloors,
  shellSingleQuote,
} from './plan-repair-sketchup'
import {
  computeSurfaceContours,
} from './surface-contours'

describe('plan-repair-sketchup', () => {

  it('keeps a DWG task on the CAD drawing when the model names a preview image', () => {
    const root = mkdtempSync(join(tmpdir(), 'tm-su-dwg-preview-'))
    writeFileSync(join(root, 'JJ2-2_floor plan_copy.dwg'), 'dwg')
    writeFileSync(join(root, 'final_floorplan_design.png'), 'png')
    vi.mocked(resolveTaskToolWorkingDirectory).mockReturnValue(root)
    expect(
      resolveFloorplanParseSource(
        {
          id: '550e8400-e29b-41d4-a716-446655440098',
          workspaceId: '00000000-0000-0000-0000-000000000002',
          assistantId: 'assistant-1',
          workspaceRoot: root,
          metadata: {},
          goal: '工作区中有一份dwg图纸，其中没有布置家具，按图纸建模，包括墙、地、门窗。',
        },
        'final_floorplan_design.png',
      ),
    ).toBe('JJ2-2_floor plan_copy.dwg')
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

  it('does not parse a root preview image when the requested DWG name is missing', () => {
    const root = mkdtempSync(join(tmpdir(), 'tm-su-preview-source-'))
    writeFileSync(join(root, 'JJ2-2_floor plan_copy.dwg'), 'dwg')
    writeFileSync(join(root, 'final_floorplan_design.png'), 'png')
    const scriptPath = join(__dirname, 'floorplan-vector-parse.py')
    try {
      execFileSync(resolvePythonExecutable(), [scriptPath], {
        cwd: root,
        env: {
          ...process.env,
          TOOLMAN_SCRIPT_DIR: __dirname,
          OUT_MD: '.toolman/su/floorplan_parse_report.md',
          OUT_JSON: '.toolman/su/floorplan_parse.json',
          REQUESTED_SOURCE: 'floorplan.dwg',
        },
        encoding: 'utf8',
      })
    } catch {
      // The placeholder DWG cannot convert; the parse must still not switch to the PNG.
    }
    const parsedPath = join(root, '.toolman/su/floorplan_parse.json')
    if (existsSync(parsedPath)) {
      const parsed = JSON.parse(readFileSync(parsedPath, 'utf8')) as { source_kind?: string; source_file?: string }
      expect(parsed.source_file ?? '').not.toContain('final_floorplan_design')
      expect(parsed.source_kind).not.toBe('raster')
    }
    const reportPath = join(root, '.toolman/su/floorplan_parse_report.md')
    if (existsSync(reportPath)) {
      expect(readFileSync(reportPath, 'utf8')).not.toContain('final_floorplan_design.png')
    }
  })

  it('does not treat the wall overlay as the drawing when the requested DWG name is missing', () => {
    const root = mkdtempSync(join(tmpdir(), 'tm-su-overlay-source-'))
    writeFileSync(join(root, 'JJ2-2_floor plan_copy.dwg'), 'dwg')
    mkdirSync(join(root, 'scripts', 'su_phases'), { recursive: true })
    writeFileSync(join(root, 'scripts/su_phases/floorplan_wall_overlay.png'), 'png')
    const scriptPath = join(__dirname, 'floorplan-vector-parse.py')
    let failed = false
    try {
      execFileSync(resolvePythonExecutable(), [scriptPath], {
        cwd: root,
        env: {
          ...process.env,
          TOOLMAN_SCRIPT_DIR: __dirname,
          OUT_MD: '.toolman/su/floorplan_parse_report.md',
          OUT_JSON: '.toolman/su/floorplan_parse.json',
          REQUESTED_SOURCE: 'floorplan.dwg',
        },
        encoding: 'utf8',
      })
    } catch {
      failed = true
    }
    const parsedPath = join(root, '.toolman/su/floorplan_parse.json')
    if (existsSync(parsedPath)) {
      const parsed = JSON.parse(readFileSync(parsedPath, 'utf8')) as { source_kind?: string; source_file?: string }
      expect(parsed.source_file ?? '').not.toContain('floorplan_wall_overlay')
      expect(parsed.source_kind).not.toBe('raster')
    } else {
      expect(failed).toBe(true)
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

  it('builds an 8 mm ceiling on the wall top along the wall inner faces', () => {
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
    expect((JSON.parse(push!.tool!.argsJson) as { distance: number }).distance).toBe(8)
    expect(plan.issues.map((issue) => issue.code)).toEqual(['ceiling_no_space'])
  })

  it('gives the room ceiling the id of the ceiling zone inside it', () => {
    const root = mkdtempSync(join(tmpdir(), 'tm-su-ceiling-zone-'))
    writeFileSync(
      join(root, 'design_model.json'),
      JSON.stringify({
        metadata: { ceiling_height: 2700 },
        walls: {
          wall_s: { path: [[0, 0, 0], [4000, 0, 0]], thickness: 200, height: 2700 },
          wall_e: { path: [[4000, 0, 0], [4000, 3000, 0]], thickness: 200, height: 2700 },
          wall_n: { path: [[4000, 3000, 0], [0, 3000, 0]], thickness: 200, height: 2700 },
          wall_w: { path: [[0, 3000, 0], [0, 0, 0]], thickness: 200, height: 2700 },
        },
        spaces: {
          space_001: { name: '客厅', footprint: [[0, 0, 0], [4000, 0, 0], [4000, 3000, 0], [0, 3000, 0]] },
        },
        ceiling_zones: {
          ceiling_001: { kind: 'room_ceiling', label_point: [2000, 1500], bottom_mm: 2260 },
        },
      }),
    )
    const plan = planCeilingZones(root)
    const line = plan.steps.find((step) => step.tool?.toolName.endsWith('create_line'))
    const args = JSON.parse(line!.tool!.argsJson) as { points: number[][]; toolman_ceiling_id: string }
    expect(args.toolman_ceiling_id).toBe('ceiling_001')
    expect(args.points.every((vertex) => vertex[2] === 2700)).toBe(true)
  })

  it('keeps floors and ceilings out of the mitred wall ends', () => {
    const mitre = [[7196.4, 8680], [7030, 9000]]
    const result = computeSurfaceContours({
      walls: {
        wall_013: { path: [[7233.2, 8840, 0], [240, 8840, 0]], thickness: 320, alignment: 'center', end_cuts: { start: mitre } },
        wall_005: { path: [[8319.6, 13595.5, 0], [7161.3, 9029.5, 0]], thickness: 240, alignment: 'center', end_cuts: { end: mitre } },
        wall_011: {
          path: [[240, 10500, 0], [7375, 10500, 0]],
          thickness: 280,
          alignment: 'center',
          end_cuts: { end: [[7446, 10640], [7375, 10360]] },
        },
        wall_w: { path: [[120, 8680, 0], [120, 10640, 0]], thickness: 240, alignment: 'center' },
      },
      spaces: {
        space_004: { name: '客厅', footprint: [[200, 8900, 0], [7150, 8900, 0], [7500, 10400, 0], [200, 10400, 0]] },
      },
      metadata: { ceiling_height: 2500 },
    })
    if (result.status !== 'ok') throw new Error(result.message)
    const outlines = [...result.floors, ...result.ceilings].map((item) =>
      item.polygon.map((point) => [Math.round(point[0]), Math.round(point[1])]),
    )
    expect(outlines.length).toBe(2)
    for (const xy of outlines) {
      expect(xy).toEqual(expect.arrayContaining([[7030, 9000], [7375, 10360]]))
      expect(xy.some(([x, y]) => x! > 7031 && y! > 9000 && y! < 9060)).toBe(false)
    }
  })

  it('runs the floor to the centreline of a door in an oblique wall', () => {
    const mitre = [[7196.4, 8680], [7030, 9000]]
    const result = computeSurfaceContours({
      walls: {
        wall_001: { path: [[2225, 9000, 0], [2225, 10360, 0]], thickness: 100, alignment: 'center' },
        wall_005: {
          path: [[8319.6, 13595.5, 0], [7161.3, 9029.5, 0]],
          thickness: 240,
          alignment: 'center',
          end_cuts: { start: [[8554.9, 14035], [8203.3, 13625]], end: mitre },
        },
        wall_011: {
          path: [[240, 10500, 0], [7375, 10500, 0]],
          thickness: 280,
          alignment: 'center',
          end_cuts: { end: [[7446, 10640], [7375, 10360]] },
        },
        wall_013: { path: [[7233.2, 8840, 0], [240, 8840, 0]], thickness: 320, alignment: 'center', end_cuts: { start: mitre } },
      },
      openings: { door_006: { type: 'door', host_wall: 'wall_005', offset: 3656.5, width: 825 } },
      spaces: {
        space_004: {
          name: '过道',
          footprint: [
            [2200, 8850], [2200, 10500], [3400, 10500], [6347.4, 10587.9],
            [6554.8, 10495.1], [7509.5, 10472.3], [7150, 9050], [7150, 8850], [3400, 8850],
          ],
        },
      },
    })
    if (result.status !== 'ok') throw new Error(result.message)
    const floor = result.floors[0]!.polygon
    expect(Math.max(...floor.map((point) => point[0]))).toBeGreaterThan(7415)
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


