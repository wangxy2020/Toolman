import { describe, expect, it } from 'vitest'

import type { AgentTask } from '@toolman/shared'

import { validateMoveDeltaEvidence } from './reflection-geom-evidence'

function taskWithMove(output: Record<string, unknown>, delta = { x: 200, y: 0, z: 0 }): AgentTask {
  return {
    id: 't1',
    title: '左移',
    goal: '左移 200mm',
    status: 'reflecting',
    history: [
      {
        id: 's1',
        kind: 'tool',
        title: '平移',
        status: 'completed',
        lane: 'branch',
        input: {
          toolName: 'mcp__sketchup-mcp-server__move_entity',
          argsJson: JSON.stringify({
            entity_ids: ['1'],
            delta_x: delta.x,
            delta_y: delta.y,
            delta_z: delta.z,
          }),
        },
        output: { text: JSON.stringify(output) },
      },
    ],
    budget: {
      maxPlannerTokens: 1000,
      maxExecutorTokensPerStep: 1000,
      maxReflectionTokens: 1000,
      maxTotalTokens: 10000,
      maxSteps: 10,
      used: { planner: 0, executor: 0, reflection: 0, total: 0 },
    },
    retryCount: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  } as unknown as AgentTask
}

describe('validateMoveDeltaEvidence', () => {
  it('passes when actual center delta matches request within 1mm', () => {
    const result = validateMoveDeltaEvidence(
      taskWithMove({
        before_bbox: { min: [0, 0, 0], max: [100, 100, 100] },
        after_bbox: { min: [200, 0, 0], max: [300, 100, 100] },
      }),
    )
    expect(result).toEqual({ ok: true })
  })

  it('fails when actual delta exceeds tolerance', () => {
    const result = validateMoveDeltaEvidence(
      taskWithMove({
        before_bbox: { min: [0, 0, 0], max: [100, 100, 100] },
        after_bbox: { min: [50, 0, 0], max: [150, 100, 100] },
      }),
    )
    expect(result.ok).toBe(false)
  })
})
