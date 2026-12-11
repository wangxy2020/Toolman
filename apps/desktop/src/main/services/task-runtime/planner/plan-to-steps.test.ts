import { describe, expect, it } from 'vitest'

import {
  describeIncompleteToolArgs,
  taskPlanStepToTaskStepRecord,
  taskPlanToStepRecords,
} from './plan-to-steps'

describe('plan-to-steps', () => {
  it('flags empty place_component args as incomplete', () => {
    expect(describeIncompleteToolArgs('place_component', '{}')).toBe(
      'place_component 缺少 component_name',
    )
    expect(
      describeIncompleteToolArgs(
        'mcp__sketchup-mcp-server__place_component',
        JSON.stringify({ component_name: '沙发' }),
      ),
    ).toBeNull()
  })

  it('skips empty place_component instead of failing the plan', () => {
    const step = taskPlanStepToTaskStepRecord({
      kind: 'tool',
      title: '放置组件',
      tool: {
        toolName: 'mcp__sketchup-mcp-server__place_component',
        argsJson: '{}',
      },
    })
    expect(step.status).toBe('skipped')
    expect(step.error).toMatch(/component_name/)
  })

  it('converts tool steps to executable records', () => {
    const [step] = taskPlanToStepRecords({
      goal: 'test',
      steps: [
        {
          kind: 'tool',
          title: 'Read file',
          tool: { toolName: 'fs_read', argsJson: '{"path":"a.txt"}' },
        },
      ],
    })

    expect(step?.kind).toBe('tool')
    expect(step?.status).toBe('pending')
    expect(step?.input).toMatchObject({ toolName: 'fs_read' })
  })

  it('keeps non-tool kinds as pending planning steps', () => {
    const step = taskPlanStepToTaskStepRecord({
      kind: 'scan',
      title: 'Scan workspace',
      description: 'List files first',
    })

    expect(step.kind).toBe('scan')
    expect(step.input).toMatchObject({ plannedKind: 'scan' })
  })
})
