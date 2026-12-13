import { describe, expect, it } from 'vitest'

import type { AgentTask } from '@toolman/shared'

import {
  buildDirectoryCsvFromFsListOutput,
  extractEntityIdsFromSelectionOutput,
  findPreviousCompletedToolStep,
  injectStepContextIntoToolArgs,
  summarizeStepOutputText,
} from './step-context'

const baseTask = (): AgentTask => ({
  id: '550e8400-e29b-41d4-a716-446655440000',
  workspaceId: '00000000-0000-0000-0000-000000000002',
  title: 'Step context test',
  status: 'executing',
  retryCount: 0,
  history: [],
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
})

describe('step-context', () => {
  it('finds the previous completed tool step', () => {
    const task = {
      ...baseTask(),
      history: [
        {
          id: 'step-1',
          kind: 'tool' as const,
          title: 'List',
          status: 'completed' as const,
          output: { text: '[file] a.txt' },
          retryCount: 0,
        },
        {
          id: 'step-2',
          kind: 'tool' as const,
          title: 'Write',
          status: 'pending' as const,
          retryCount: 0,
        },
      ],
    }

    expect(findPreviousCompletedToolStep(task, 'step-2')?.id).toBe('step-1')
  })

  it('builds csv content from fs_list output', () => {
    const csv = buildDirectoryCsvFromFsListOutput('[dir] docs\n[file] readme.md\n')
    expect(csv).toContain('path,type,name')
    expect(csv).toContain(',dir,docs')
    expect(csv).toContain(',file,readme.md')
  })

  it('injects fs_list output into placeholder fs_write content', () => {
    const argsJson = injectStepContextIntoToolArgs(
      'fs_write',
      JSON.stringify({ path: 'listing.csv', content: 'path,type,name\n' }),
      '[file] demo.txt\n',
    )

    const parsed = JSON.parse(argsJson) as { content: string }
    expect(parsed.content).toContain('demo.txt')
    expect(parsed.content).toContain('path,type,name')
  })

  it('replaces explicit previous-output tokens', () => {
    const argsJson = injectStepContextIntoToolArgs(
      'fs_write',
      JSON.stringify({ path: 'out.txt', content: 'Result:\n{{PREV_STEP_OUTPUT}}' }),
      'hello world',
    )

    expect(JSON.parse(argsJson).content).toBe('Result:\nhello world')
  })

  it('injects entity_ids from selection output for move_entity', () => {
    const selection = JSON.stringify({
      entities: [{ entityID: 42, bounding_box: { min: [0, 0, 0], max: [100, 200, 300] } }],
    })
    expect(extractEntityIdsFromSelectionOutput(selection)).toEqual(['42'])

    const argsJson = injectStepContextIntoToolArgs(
      'mcp__sketchup-mcp-server__move_entity',
      JSON.stringify({
        entity_ids: ['__SELECTION__'],
        delta_x: -200,
        delta_y: 0,
        delta_z: 0,
      }),
      selection,
    )
    const parsed = JSON.parse(argsJson) as { entity_ids: string[] }
    expect(parsed.entity_ids).toEqual(['42'])
  })

  it('injects the drawn floor group into the following push_pull', () => {
    const argsJson = injectStepContextIntoToolArgs(
      'mcp__sketchup-mcp-server__push_pull',
      JSON.stringify({ entity_ids: ['__RESOLVE__'], distance: 50 }),
      JSON.stringify({ entity_ids: ['119900'], status: 'success' }),
    )
    expect(JSON.parse(argsJson)).toEqual({ entity_ids: ['119900'], distance: 50 })

    const fromRepr = injectStepContextIntoToolArgs(
      'mcp__sketchup-mcp-server__push_pull',
      JSON.stringify({ entity_ids: ['__RESOLVE__'], distance: 50 }),
      "{'entity_ids': ['119901'], 'status': 'success'}",
    )
    expect(JSON.parse(fromRepr)).toEqual({ entity_ids: ['119901'], distance: 50 })
  })

  it('injects wall_id for create_window from resolve / selection', () => {
    const resolved = JSON.stringify({ entity_ids: ['991'] })
    const fromResolve = injectStepContextIntoToolArgs(
      'mcp__sketchup-mcp-server__create_window',
      JSON.stringify({
        wall_id: '__RESOLVE__',
        position_x: 1000,
        width: 1200,
        height: 1000,
      }),
      resolved,
    )
    expect(JSON.parse(fromResolve).wall_id).toBe('991')

    const selection = JSON.stringify({
      entities: [{ entityID: 77 }],
    })
    const fromSelection = injectStepContextIntoToolArgs(
      'mcp__sketchup-mcp-server__create_door',
      JSON.stringify({
        wall_id: '<待定墙ID>',
        right_offset: 705,
      }),
      selection,
    )
    expect(JSON.parse(fromSelection).wall_id).toBe('77')
  })

  it('drops opening wall pieces when deleting queried door and window leaves', () => {
    const query = JSON.stringify({
      entities: [
        { entityID: '11', type: 'group', name: '门_001' },
        { entityID: '13', type: 'group', name: '门_001_过梁' },
        { entityID: '14', type: 'group', name: '窗_窗台' },
      ],
    })
    const argsJson = injectStepContextIntoToolArgs(
      'mcp__sketchup-mcp-server__delete_entity',
      JSON.stringify({ entity_ids: ['__RESOLVE__'], skip_opening_wall_pieces: true }),
      query,
    )
    expect(JSON.parse(argsJson)).toEqual({ entity_ids: ['11'] })
  })

  it('keeps the full stored query text for the following delete step', () => {
    const text = `{"entity_ids":[${'"119416",'.repeat(20)}"119847"],"entities":[]}`
    expect(text.length).toBeGreaterThan(200)
    expect(
      summarizeStepOutputText({
        id: 'step-query',
        kind: 'tool',
        title: '查找已有地面',
        status: 'completed',
        output: { text },
        retryCount: 0,
      }),
    ).toBe(text)
  })

  it('reads floor ids from a query result that was cut off before the closing bracket', () => {
    const ids = Array.from({ length: 28 }, (_, index) => String(119416 + index))
    const truncated = `{"operation_id":"query_entities","status":"success","entity_ids":[${ids
      .map((id) => `"${id}"`)
      .join(', ')}`
    const argsJson = injectStepContextIntoToolArgs(
      'mcp__sketchup-mcp-server__delete_entity',
      JSON.stringify({ entity_ids: ['__RESOLVE__'] }),
      truncated,
    )
    expect(JSON.parse(argsJson)).toEqual({ entity_ids: ids })
  })

  it('clears the resolve placeholder when a floor query finds nothing', () => {
    const argsJson = injectStepContextIntoToolArgs(
      'mcp__sketchup-mcp-server__delete_entity',
      JSON.stringify({ entity_ids: ['__RESOLVE__'] }),
      JSON.stringify({ entity_ids: [], entities: [] }),
    )
    expect(JSON.parse(argsJson)).toEqual({ entity_ids: [] })
  })
})
