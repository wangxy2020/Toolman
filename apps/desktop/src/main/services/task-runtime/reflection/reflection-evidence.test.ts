import {
  describe,
  expect,
  it,
} from 'vitest'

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

})
