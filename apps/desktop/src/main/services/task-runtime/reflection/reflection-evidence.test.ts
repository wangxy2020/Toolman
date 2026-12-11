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
})
