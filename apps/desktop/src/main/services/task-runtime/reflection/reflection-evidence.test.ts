import { describe, expect, it } from 'vitest'

import type { AgentTask } from '@toolman/shared'

import {
  rejectReflectionPassWithoutEvidence,
  validateTaskPassEvidence,
} from './reflection-evidence'

const baseTask = (patch: Partial<AgentTask> = {}): AgentTask => ({
  id: '550e8400-e29b-41d4-a716-446655440000',
  workspaceId: '00000000-0000-0000-0000-000000000002',
  title: 'Evidence test',
  goal: patch.goal ?? '检查价格表并统计 IPC 金额',
  status: 'executing',
  retryCount: 0,
  history: patch.history ?? [],
  budget: {
    preset: 'network',
    maxPlannerTokens: 8000,
    maxExecutorTokensPerStep: 4000,
    maxReflectionTokens: 4000,
    maxTotalTokens: 120_000,
    maxSteps: 30,
    used: { planner: 0, executor: 0, reflection: 0, total: 0 },
  },
  metadata: {},
  createdAt: Date.now(),
  updatedAt: Date.now(),
  ...patch,
})

describe('reflection-evidence', () => {
  it('rejects pass when excel analysis goal has only trivial bash output', () => {
    const task = baseTask({
      history: [
        {
          id: 'step-1',
          kind: 'tool',
          title: 'bash',
          status: 'completed',
          input: { toolName: 'bash', argsJson: '{}' },
          output: { text: '已写入文件: summary_report.csv\n' },
          retryCount: 0,
        },
      ],
    })

    const result = validateTaskPassEvidence(task)
    expect(result.ok).toBe(false)
  })

  it('downgrades hallucinated pass from reflection model', () => {
    const task = baseTask({
      history: [
        {
          id: 'step-1',
          kind: 'tool',
          title: 'bash',
          status: 'completed',
          input: { toolName: 'bash', argsJson: '{}' },
          output: { text: 'done' },
          retryCount: 0,
        },
      ],
    })

    const adjusted = rejectReflectionPassWithoutEvidence(task, {
      verdict: 'pass',
      reason: 'all good',
      summary: '任务执行完毕，产物为 summary_report.csv。',
    })

    expect(adjusted.verdict).toBe('fail')
    expect(adjusted.reason).toMatch(/未找到|统计/)
  })

  it('accepts SketchUp goals completed via build_and_execute_rectangular_space', () => {
    const task = baseTask({
      goal: '使用 sketchup 建一个 4000x5000 客厅',
      history: [
        {
          id: 'step-1',
          kind: 'tool',
          title: 'space',
          status: 'completed',
          input: {
            toolName: 'mcp__sketchup-mcp-server__build_and_execute_rectangular_space',
            argsJson: '{}',
          },
          output: { text: '{"ok":true,"executed":true,"space_id":"living"}' },
          retryCount: 0,
        },
        {
          id: 'step-2',
          kind: 'tool',
          title: 'P6 场景验收',
          status: 'completed',
          input: {
            toolName: 'mcp__sketchup-mcp-server__get_scene_info',
            argsJson: '{}',
          },
          output: { text: '{"entities":12,"bbox":[0,0,0,4000,5000,3000]}' },
          retryCount: 0,
        },
      ],
    })

    expect(validateTaskPassEvidence(task)).toEqual({ ok: true })
  })

  it('rejects SketchUp cube goals when create_box only returned Error text', () => {
    const task = baseTask({
      goal: '使用sketchup，绘制一个边长为1000mm的立方体。',
      history: [
        {
          id: 'step-1',
          kind: 'tool',
          title: 'bridge',
          status: 'completed',
          input: { toolName: 'mcp__sketchup-mcp-server__get_bridge_info', argsJson: '{}' },
          output: { text: '{"version":"1.0.0","socket_path":"/tmp/su_bridge.sock"}' },
          retryCount: 0,
        },
        {
          id: 'step-2',
          kind: 'tool',
          title: 'box',
          status: 'completed',
          input: { toolName: 'mcp__sketchup-mcp-server__create_box', argsJson: '{}' },
          output: { text: 'Error: Error executing tool create_box: validation errors' },
          retryCount: 0,
        },
      ],
    })

    const result = validateTaskPassEvidence(task)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.reason).toMatch(/SketchUp|CAD|建模/)
    }
  })

  it('rejects floorplan parse goals that only ran coarse import_source_pipeline', () => {
    const task = baseTask({
      goal: '解析 PLY_floor plan.dwg 图纸并提取可用于建模的结构化信息',
      history: [
        {
          id: 'step-1',
          kind: 'tool',
          title: '导入',
          status: 'completed',
          input: {
            toolName: 'mcp__sketchup-mcp-server__import_source_pipeline',
            argsJson: '{}',
          },
          output: { text: '{"status":"imported","mode":"coarse","import_id":"import_001"}' },
          retryCount: 0,
        },
      ],
    })

    const result = validateTaskPassEvidence(task)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.reason).toMatch(/矢量识别|floorplan_parse|coarse/)
    }
  })

  it('accepts floorplan parse goals with vector recognition bash output', () => {
    const task = baseTask({
      goal: '解析 PLY_floor plan.dwg 图纸并提取可用于建模的结构化信息',
      history: [
        {
          id: 'step-1',
          kind: 'tool',
          title: '矢量识别',
          status: 'completed',
          input: {
            toolName: 'bash',
            argsJson: JSON.stringify({
              command: 'python3 <<\'PY\'\nimport ezdxf\n# floorplan_parse_report.md\nPY',
            }),
          },
          output: {
            text: '已写入 scripts/su_phases/floorplan_parse_report.md\n{"rooms":["主卧"],"entity_count":850}',
          },
          retryCount: 0,
        },
      ],
    })

    expect(validateTaskPassEvidence(task)).toEqual({ ok: true })
  })

  it('rejects parse completion when import review still needs review', async () => {
    const { mkdirSync, mkdtempSync, writeFileSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const root = mkdtempSync(join(tmpdir(), 'tm-parse-gap-'))
    mkdirSync(join(root, 'scripts/su_phases'), { recursive: true })
    writeFileSync(
      join(root, 'scripts/su_phases/floorplan_parse_report.md'),
      '# 识别报告\n墙、门、窗、房间和标注已经写入，等待对照图纸复核。\n',
    )
    writeFileSync(
      join(root, 'design_model.json'),
      JSON.stringify({
        metadata: { geometry_qa: { passed: true, status: 'passed' } },
        walls: {},
        openings: { d1: { type: 'door' } },
        spaces: {},
      }),
    )
    const task = baseTask({
      goal: '解析 PLY_floor plan.dwg 图纸并提取可用于建模的结构化信息',
      workspaceRoot: root,
      history: [
        {
          id: 'step-1',
          kind: 'tool',
          title: '矢量识别',
          status: 'completed',
          input: {
            toolName: 'bash',
            argsJson: JSON.stringify({
              command: 'python3 # floorplan_parse_report.md',
            }),
          },
          output: { text: '已写入 scripts/su_phases/floorplan_parse_report.md' },
          retryCount: 0,
        },
        {
          id: 'step-2',
          kind: 'tool',
          title: '复核',
          status: 'completed',
          input: {
            toolName: 'mcp__sketchup-mcp-server__review_import_stages',
            argsJson: '{}',
          },
          output: { text: '{"status":"needs_review","stages":[{"status":"needs_review"}]}' },
          retryCount: 0,
        },
      ],
    })
    const result = validateTaskPassEvidence(task)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toMatch(/needs_review/)
  })

  it('requires modeling in the same long task when the user asked to model the drawing', async () => {
    const { mkdirSync, mkdtempSync, writeFileSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const root = mkdtempSync(join(tmpdir(), 'tm-parse-confirm-'))
    mkdirSync(join(root, '.toolman/su'), { recursive: true })
    writeFileSync(
      join(root, '.toolman/su/floorplan_parse_report.md'),
      '# 识别报告\n墙、门、窗、房间和标注已经写入，等待对照图纸复核。\n',
    )
    writeFileSync(
      join(root, 'design_model.json'),
      JSON.stringify({
        metadata: { geometry_qa: { passed: true, status: 'passed' } },
        walls: { wall_001: {} },
        openings: { door_001: { type: 'door' } },
        spaces: { space_001: {} },
      }),
    )
    const history = [
      {
        id: 'step-1',
        kind: 'tool' as const,
        title: '解析',
        status: 'completed' as const,
        input: { toolName: 'toolman_floorplan_parse_pipeline', argsJson: '{}' },
        output: { text: '已写入 .toolman/su/floorplan_parse_report.md' },
        retryCount: 0,
      },
      {
        id: 'step-2',
        kind: 'tool' as const,
        title: '复核',
        status: 'completed' as const,
        input: { toolName: 'mcp__sketchup-mcp-server__review_import_stages', argsJson: '{}' },
        output: { text: '{"status":"needs_review"}' },
        retryCount: 0,
      },
    ]
    const blocked = validateTaskPassEvidence(
      baseTask({
        goal: '工作区中有一份PLY.dwg图纸，按图纸建模。',
        workspaceRoot: root,
        history,
      }),
    )
    expect(blocked.ok).toBe(false)
    if (!blocked.ok) expect(blocked.reason).toMatch(/建模步骤未成功|execute_project_model|场景/)

    const ready = validateTaskPassEvidence(
      baseTask({
        goal: '工作区中有一份PLY.dwg图纸，按图纸建模。',
        workspaceRoot: root,
        history: [
          history[0]!,
          {
            ...history[1]!,
            output: { text: '{"status":"complete"}' },
          },
          {
            id: 'step-3',
            kind: 'tool',
            title: '约束',
            status: 'completed',
            input: { toolName: 'mcp__sketchup-mcp-server__validate_import_source_constraints', argsJson: '{}' },
            output: { text: '{"status":"passed","failure_count":0}' },
            retryCount: 0,
          },
        ],
      }),
    )
    expect(ready.ok).toBe(false)
    if (!ready.ok) expect(ready.reason).toMatch(/建模步骤未成功|execute_project_model|场景/)
  })

  it('rejects CAD modeling that only executed a coarse import shell', () => {
    const task = baseTask({
      goal: '按平面图在SU中建模，注意室内净高和门洞',
      history: [
        {
          id: 'step-1',
          kind: 'tool',
          title: '导入',
          status: 'completed',
          input: {
            toolName: 'mcp__sketchup-mcp-server__import_source_pipeline',
            argsJson: '{}',
          },
          output: { text: '{"status":"imported","mode":"coarse"}' },
          retryCount: 0,
        },
        {
          id: 'step-2',
          kind: 'tool',
          title: '落模',
          status: 'completed',
          input: {
            toolName: 'mcp__sketchup-mcp-server__execute_project_model',
            argsJson: '{}',
          },
          output: { text: '{"status":"success","executed":true}' },
          retryCount: 0,
        },
        {
          id: 'step-3',
          kind: 'tool',
          title: 'P6 场景验收',
          status: 'completed',
          input: {
            toolName: 'mcp__sketchup-mcp-server__get_scene_info',
            argsJson: '{}',
          },
          output: { text: '{"entities":12}' },
          retryCount: 0,
        },
      ],
    })

    const result = validateTaskPassEvidence(task)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.reason).toMatch(/矢量识别|floorplan_parse|coarse/)
    }
  })

  it('reports a lost organize receipt instead of missing organize evidence', () => {
    const task = baseTask({
      goal: '按模型类型创建群组。',
      history: [
        {
          id: 'step-0',
          kind: 'tool',
          title: 'get_scene_info',
          status: 'completed',
          input: {
            toolName: 'mcp__sketchup-mcp-server__get_scene_info',
            argsJson: '{}',
          },
          output: { text: '{"status":"ok","entity_counts":{"groups":3}}' },
          retryCount: 0,
        },
        {
          id: 'step-1',
          kind: 'tool',
          title: '按类型创建群组',
          status: 'failed',
          input: {
            toolName: 'mcp__sketchup-mcp-server__organize_project_entities',
            argsJson: '{}',
          },
          output: {
            text: 'Error: SuBridge response was lost after sending the request; execution outcome is unknown, so the write was not retried.',
          },
          retryCount: 0,
        },
      ],
    })
    const result = validateTaskPassEvidence(task)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.reason).toContain('回执丢失')
      expect(result.reason).not.toContain('缺少 organize_project_entities')
    }
  })

  it('accepts a successful organize whose stored output was truncated', () => {
    const full = JSON.stringify(
      {
        status: 'success',
        organization: {
          leaf_count: 42,
          tree: {
            '01_结构': { children: { wall: { children: {}, leaves: [] } }, leaves: [] },
            '02_门窗': { children: { 门: { children: {}, leaves: [] } }, leaves: [] },
          },
          quality: { ok: true },
        },
        note: 'x'.repeat(2000),
      },
      null,
      2,
    )
    const truncated = `${full.slice(0, 1200)}\n…（已截断，原文 ${full.length} 字；完整结果见任务日志）`
    const task = baseTask({
      goal: '按模型类型创建群组。',
      history: [
        {
          id: 'step-1',
          kind: 'tool',
          title: '按类型创建群组',
          status: 'completed',
          input: {
            toolName: 'mcp__sketchup-mcp-server__organize_project_entities',
            argsJson: '{}',
          },
          output: { text: truncated },
          retryCount: 0,
        },
      ],
    })

    expect(validateTaskPassEvidence(task)).toEqual({ ok: true })
  })

  it('accepts compact organize output followed by the tool-results pointer', () => {
    const compact =
      '{"status":"success","organization":{"scheme":"by_category","leaf_count":83,"quality":{"ok":true,"reason":"","other_ratio":0,"total":83}},"quality":{"ok":true,"reason":"","total":83}}\n…（完整结果已写入任务 tool-results。按上面的 missing、bbox_mismatch 和门槛缺口修复，不要反复读取 design_model。）\n…（完整结果见 /tmp/task/tool-results/organize.txt）'
    const task = baseTask({
      goal: '按模型类型创建群组。',
      history: [
        {
          id: 'step-1',
          kind: 'tool',
          title: '按类型创建群组',
          status: 'completed',
          input: {
            toolName: 'mcp__sketchup-mcp-server__organize_project_entities',
            argsJson: '{}',
          },
          output: { text: compact },
          retryCount: 0,
        },
        {
          id: 'step-2',
          kind: 'tool',
          title: 'get_scene_info',
          status: 'completed',
          input: {
            toolName: 'mcp__sketchup-mcp-server__get_scene_info',
            argsJson: '{}',
          },
          output: { text: '{"status":"ok","entity_counts":{"groups":3,"faces":0}}' },
          retryCount: 0,
        },
      ],
    })
    expect(validateTaskPassEvidence(task)).toEqual({ ok: true })
  })

  it('accepts truncated organize evidence that only keeps quality.total', () => {
    const truncated =
      '{"status":"success","organization":{"quality":{"ok":true,"total":2173},"tree":{"01_结构":{},"02_门窗":{}}}\n…（已截断，原文 9000 字；完整结果见任务日志）'
    const task = baseTask({
      goal: '按模型类型创建群组。',
      history: [
        {
          id: 'step-1',
          kind: 'tool',
          title: '按类型创建群组',
          status: 'completed',
          input: {
            toolName: 'mcp__sketchup-mcp-server__organize_project_entities',
            argsJson: '{}',
          },
          output: { text: truncated },
          retryCount: 0,
        },
      ],
    })
    expect(validateTaskPassEvidence(task)).toEqual({ ok: true })
  })

  it('accepts furniture placement from an earlier parse without a new parse', () => {
    const task = baseTask({
      goal: '根据已解析的图纸数据，进行家具布置',
      history: [
        {
          id: 'step-1',
          kind: 'tool',
          title: '按解析数据布置家具',
          status: 'completed',
          input: {
            toolName: 'mcp__sketchup-mcp-server__place_parsed_furniture',
            argsJson: '{}',
          },
          output: {
            text: JSON.stringify({
              status: 'success',
              placed_count: 14,
              already_placed_count: 0,
            }),
          },
          retryCount: 0,
        },
        {
          id: 'step-2',
          kind: 'tool',
          title: '场景验收',
          status: 'completed',
          input: {
            toolName: 'mcp__sketchup-mcp-server__get_scene_info',
            argsJson: '{}',
          },
          output: { text: '{"entity_counts":{"groups":64,"components":0}}' },
          retryCount: 0,
        },
      ],
    })
    expect(validateTaskPassEvidence(task)).toEqual({ ok: true })
  })

  it('does not treat furniture 落模 as a wall execute', () => {
    const task = baseTask({
      goal: '根据之间解析出来的家具的数据，在模型中进行家具的落模。',
      history: [
        {
          id: 'step-1',
          kind: 'tool',
          title: '检查 design_model.json',
          status: 'completed',
          input: { toolName: 'fs_read', argsJson: '{}' },
          output: { text: '{"walls":{}}' },
          retryCount: 0,
        },
      ],
    })
    expect(validateTaskPassEvidence(task)).toEqual({
      ok: false,
      reason: '没有按已解析数据布置家具',
    })
  })

  it('accepts floors created from a room footprint face', () => {
    const task = baseTask({
      goal: '按墙的轮廓创建地面，厚度50mm',
      history: [
        {
          id: 'step-1',
          kind: 'tool',
          title: '创建地面 次卧2 顶面',
          status: 'completed',
          input: {
            toolName: 'mcp__sketchup-mcp-server__create_face',
            argsJson: '{}',
          },
          output: {
            text: "{'entity_ids': ['601'], 'model_revision': 1}",
          },
          retryCount: 0,
        },
        {
          id: 'step-2',
          kind: 'tool',
          title: '场景验收',
          status: 'completed',
          input: {
            toolName: 'mcp__sketchup-mcp-server__get_scene_info',
            argsJson: '{}',
          },
          output: { text: '{"entity_counts":{"groups":70,"components":0}}' },
          retryCount: 0,
        },
      ],
    })
    expect(validateTaskPassEvidence(task)).toEqual({ ok: true })
  })

  it('accepts floors drawn with lines and extruded', () => {
    const task = baseTask({
      goal: '按墙的轮廓创建地面，厚度50mm',
      history: [
        {
          id: 'step-1',
          kind: 'tool',
          title: '拉伸地面 主卧',
          status: 'completed',
          input: {
            toolName: 'mcp__sketchup-mcp-server__push_pull',
            argsJson: '{}',
          },
          output: {
            text: "{'entity_ids': ['701'], 'model_revision': 1}",
          },
          retryCount: 0,
        },
        {
          id: 'step-2',
          kind: 'tool',
          title: '场景验收',
          status: 'completed',
          input: {
            toolName: 'mcp__sketchup-mcp-server__get_scene_info',
            argsJson: '{}',
          },
          output: { text: '{"entity_counts":{"groups":70,"components":0}}' },
          retryCount: 0,
        },
      ],
    })
    expect(validateTaskPassEvidence(task)).toEqual({ ok: true })
  })

  it('accepts floors created from the wall outline', () => {
    const task = baseTask({
      goal: '按墙的轮廓创建地面，厚度50mm',
      history: [
        {
          id: 'step-1',
          kind: 'tool',
          title: '创建地面 主卧',
          status: 'completed',
          input: {
            toolName: 'mcp__sketchup-mcp-server__create_box',
            argsJson: '{}',
          },
          output: {
            text: "{'entity_ids': ['501'], 'model_revision': 1}",
          },
          retryCount: 0,
        },
        {
          id: 'step-2',
          kind: 'tool',
          title: '场景验收',
          status: 'completed',
          input: {
            toolName: 'mcp__sketchup-mcp-server__get_scene_info',
            argsJson: '{}',
          },
          output: { text: '{"entity_counts":{"groups":70,"components":0}}' },
          retryCount: 0,
        },
      ],
    })
    expect(validateTaskPassEvidence(task)).toEqual({ ok: true })
  })

  it('rejects continue-落模 that only read an empty scene', () => {
    const task = baseTask({
      goal: '根据已确认的矢量设计模型，执行完整的项目落模和实体组织',
      history: [
        {
          id: 'step-1',
          kind: 'tool',
          title: '整理和组织落模后的项目实体',
          status: 'skipped',
          input: {
            toolName: 'mcp__sketchup-mcp-server__organize_project_entities',
            argsJson: '{}',
          },
          retryCount: 0,
        },
        {
          id: 'step-2',
          kind: 'tool',
          title: '获取最终场景信息以进行验收检查',
          status: 'completed',
          input: {
            toolName: 'mcp__sketchup-mcp-server__get_scene_info',
            argsJson: '{}',
          },
          output: {
            text: JSON.stringify({
              entity_counts: { faces: 0, edges: 0, groups: 0, components: 1 },
            }),
          },
          retryCount: 0,
        },
      ],
    })

    const result = validateTaskPassEvidence(task)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.reason).toMatch(/execute_project_model|墙体/)
    }
  })
})
