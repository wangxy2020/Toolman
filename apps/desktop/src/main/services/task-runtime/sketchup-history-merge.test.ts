import { describe, expect, it } from 'vitest'
import type { AgentTask, TaskPlan, TaskStepRecord } from '@toolman/shared'

import {
  dedupeSketchUpHistory,
  mergeSketchUpPhasedHistory,
  normalizeSketchUpStepKey,
  wasSketchUpCadPipelineStepEffective,
} from './sketchup-history-merge'

function step(
  title: string,
  status: TaskStepRecord['status'],
  id = crypto.randomUUID(),
): TaskStepRecord {
  return {
    id,
    kind: 'tool',
    title,
    status,
    retryCount: 0,
    input: { toolName: 'mcp__sketchup-mcp-server__get_bridge_info', argsJson: '{}' },
    output: status === 'completed' ? { text: `${title}-out` } : undefined,
  }
}

describe('sketchup-history-merge', () => {
  it('normalizes legacy and new titles onto the same keys', () => {
    expect(normalizeSketchUpStepKey('P5c 按类型建三级群组')).toBe('organize')
    expect(normalizeSketchUpStepKey('P5 三级分组')).toBe('organize')
    expect(normalizeSketchUpStepKey('整理和组织落模后的项目实体')).toBe('organize')
    expect(normalizeSketchUpStepKey('围护落模到 SketchUp')).toBe('execute')
    expect(normalizeSketchUpStepKey('P5b 截图存档')).toBe('capture')
    expect(normalizeSketchUpStepKey('P7 截图存档（可选）')).toBe('capture')
  })

  it('dedupes repeated phase cycles', () => {
    const idA = '00000000-0000-4000-8000-00000000000a'
    const idB = '00000000-0000-4000-8000-00000000000b'
    const idC = '00000000-0000-4000-8000-00000000000c'
    const idD = '00000000-0000-4000-8000-00000000000d'
    const history = [
      step('P1 桥接检查', 'completed', idA),
      step('P5 三级分组', 'completed', idB),
      step('P1 桥接检查', 'completed', idC),
      step('P5 三级分组', 'pending', idD),
    ]
    const deduped = dedupeSketchUpHistory(history)
    expect(deduped).toHaveLength(2)
    expect(deduped[0]?.id).toBe(idC)
    expect(deduped[1]?.status).toBe('pending')
  })

  it('preserves branch suggestion steps across trunk merge', () => {
    const task = {
      id: '550e8400-e29b-41d4-a716-446655440099',
      workspaceId: '00000000-0000-0000-0000-000000000002',
    } as AgentTask
    const phased: TaskPlan = {
      goal: '在SU中建模',
      summary: 'compact',
      steps: [
        {
          kind: 'tool',
          title: 'P1 桥接检查',
          tool: { toolName: 'mcp__sketchup-mcp-server__get_bridge_info', argsJson: '{}' },
        },
      ],
    }
    const prior = [
      { ...step('P1 桥接检查', 'completed'), lane: 'trunk' as const, trunkKey: 'bridge' },
      {
        ...step('按房间摆家具', 'failed'),
        lane: 'branch' as const,
        input: {
          toolName: 'mcp__sketchup-mcp-server__get_scene_info',
          argsJson: '{}',
        },
      },
    ]
    const merged = mergeSketchUpPhasedHistory(task, phased, prior)
    expect(merged.some((s) => s.title === '按房间摆家具' && s.status === 'pending')).toBe(true)
    expect(merged.some((s) => s.title === 'P1 桥接检查' && s.status === 'completed')).toBe(true)
  })

  it('does not reuse organize when prior output was not an effective success', () => {
    const task = {
      id: '550e8400-e29b-41d4-a716-446655440099',
      workspaceId: '00000000-0000-0000-0000-000000000002',
    } as AgentTask
    const phased: TaskPlan = {
      goal: '在SU中建模',
      summary: 'compact',
      steps: [
        {
          kind: 'tool',
          title: 'P5 三级分组',
          tool: {
            toolName: 'mcp__sketchup-mcp-server__organize_project_entities',
            argsJson: '{}',
          },
        },
      ],
    }
    const prior = [
      {
        ...step('P5 三级分组', 'completed'),
        output: { text: JSON.stringify({ status: 'dry_run', executed_batches: 0 }) },
      },
    ]
    const merged = mergeSketchUpPhasedHistory(task, phased, prior)
    expect(merged).toHaveLength(1)
    expect(merged[0]?.status).toBe('pending')
  })

  it('merges prior completed work into a fresh plan without appending another cycle', () => {
    const task = {
      id: '550e8400-e29b-41d4-a716-446655440099',
      workspaceId: '00000000-0000-0000-0000-000000000002',
    } as AgentTask
    const phased: TaskPlan = {
      goal: '在SU中建模',
      summary: 'compact',
      steps: [
        {
          kind: 'tool',
          title: 'P1 桥接检查',
          tool: { toolName: 'mcp__sketchup-mcp-server__get_bridge_info', argsJson: '{}' },
        },
        {
          kind: 'tool',
          title: 'P5 三级分组',
          tool: {
            toolName: 'mcp__sketchup-mcp-server__organize_project_entities',
            argsJson: '{}',
          },
        },
        {
          kind: 'tool',
          title: 'P6 场景验收',
          tool: { toolName: 'mcp__sketchup-mcp-server__get_scene_info', argsJson: '{}' },
        },
      ],
    }
    const prior = [
      step('P1 桥接检查', 'completed'),
      {
        ...step('P5c 按类型建三级群组', 'completed'),
        output: {
          text: JSON.stringify({ status: 'success', executed_batches: 2 }),
        },
      },
      step('P1 桥接检查', 'completed'),
    ]
    const merged = mergeSketchUpPhasedHistory(task, phased, prior)
    expect(merged).toHaveLength(3)
    expect(merged[0]?.status).toBe('completed')
    expect(merged[1]?.status).toBe('completed')
    expect(merged[1]?.output).toEqual({
      text: JSON.stringify({ status: 'success', executed_batches: 2 }),
    })
    expect(merged[2]?.status).toBe('pending')
  })

  it('counts a compacted organize result with grouped leaves as effective', () => {
    const organize = {
      ...step('organize_project_entities', 'completed'),
      input: { toolName: 'mcp__sketchup-mcp-server__organize_project_entities', argsJson: '{}' },
      output: {
        text: '{"status":"success","organization":{"leaf_count":88}}\n…（完整结果已写入任务 tool-results）\n…（完整结果见 /p/tool-results/x.txt）',
      },
    }
    expect(wasSketchUpCadPipelineStepEffective(organize)).toBe(true)
  })
})
