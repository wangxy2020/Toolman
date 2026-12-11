import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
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
  looksLikeSketchUpCadGoal,
  looksLikeSketchUpConfirmUtterance,
  looksLikeSketchUpContinueExecuteGoal,
  looksLikeSketchUpFloorplanParseGoal,
  looksLikeSketchUpFloorplanParseOnlyGoal,
  looksLikeSketchUpGoal,
  looksLikeSketchUpInteriorFitOutGoal,
} from './plan-repair-goals'
import {
  buildSketchUpPhasedPlan,
  coerceSketchUpContinueExecutePlan,
  coerceSketchUpMisroutedPlan,
  patchSketchUpPlanToolArgs,
  planHasSketchUpPhaseMarkers,
  repairSketchUpCadPlan,
} from './plan-repair-sketchup'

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

  it('treats the desktop parse request as parse-only', () => {
    const goal = '工作区中有一份图纸PLY_floor plan.dwg，解析一下，生成可以建模的信息。'
    expect(looksLikeSketchUpFloorplanParseOnlyGoal(goal)).toBe(true)
  })

  it('replaces a parse-only goal with the canonical room-splitting parser', () => {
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
    expect(repaired.steps).toHaveLength(1)
    expect(repaired.steps[0]?.tool?.toolName).toBe('bash')
    const command = JSON.parse(repaired.steps[0]!.tool!.argsJson).command as string
    expect(command).toContain('同一版图内按位置区分同名房间')
    expect(command).not.toContain('已合并')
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
})


