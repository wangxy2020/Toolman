import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

import type { AgentTask } from '@toolman/shared'

const harness = vi.hoisted(() => ({ root: '' }))

vi.mock('../task-workspace.service', () => ({
  resolveTaskToolWorkingDirectory: vi.fn(() => harness.root),
}))

vi.mock('../../tool-executor.service', () => ({
  executeToolCall: vi.fn(),
}))

import { executeToolCall } from '../../tool-executor.service'
import type { ToolExecutionContext } from '../../tool-executor/types'
import { executeRecipeTool, RECIPE_TOOL_NAMES, wallsMissingFromScene } from './recipe-tools'

const context = {} as ToolExecutionContext

function task(): AgentTask {
  return {
    id: '550e8400-e29b-41d4-a716-446655440031',
    workspaceId: '00000000-0000-0000-0000-000000000002',
    title: '建模',
    goal: '按解析结果建模',
    status: 'executing',
    retryCount: 0,
    history: [],
    budget: {
      preset: 'local',
      maxPlannerTokens: 8000,
      maxExecutorTokensPerStep: 4000,
      maxReflectionTokens: 4000,
      maxTotalTokens: 120_000,
      maxSteps: 32,
      used: { planner: 0, executor: 0, reflection: 0, total: 0 },
    },
    metadata: {},
    createdAt: Date.now(),
    updatedAt: Date.now(),
    workspaceRoot: harness.root,
  }
}

function twoRoomModel(): Record<string, unknown> {
  const wall = (path: number[][]) => ({ path, thickness: 200, height: 2800 })
  return {
    walls: {
      s: wall([[0, 0, 0], [8000, 0, 0]]),
      e: wall([[8000, 0, 0], [8000, 3000, 0]]),
      n: wall([[8000, 3000, 0], [0, 3000, 0]]),
      w: wall([[0, 3000, 0], [0, 0, 0]]),
      mid: wall([[4000, 0, 0], [4000, 3000, 0]]),
    },
    spaces: {
      a: { name: '卧室', footprint: [[0, 0, 0], [4000, 0, 0], [4000, 3000, 0], [0, 3000, 0]] },
      b: { name: '书房', footprint: [[4000, 0, 0], [8000, 0, 0], [8000, 3000, 0], [4000, 3000, 0]] },
    },
  }
}

describe('recipe tools', () => {
  it('writes a full vision geometry document for the parser to replay', async () => {
    harness.root = mkdtempSync(join(tmpdir(), 'tm-recipe-vision-'))
    const result = JSON.parse(
      (
        await executeRecipeTool(
          task(),
          RECIPE_TOOL_NAMES.writeGeometry,
          {
            story_height: 2800,
            walls: [
              { path: [[0, 0], [4000, 0]], thickness: 200 },
              { path: [[4000, 0], [4000, 3000]], thickness: 200 },
              { path: [[4000, 3000], [0, 3000]], thickness: 200 },
              { path: [[0, 3000], [0, 0]], thickness: 200 },
            ],
            rooms: [{ name: '客厅', polygon: [[100, 100], [3900, 100], [3900, 2900], [100, 2900]] }],
            openings: [{ type: 'door', center: [2000, 0], width: 900 }],
            furniture: [{ name: '沙发', center: [1800, 1400], width_mm: 1800, depth_mm: 800, height_mm: 750 }],
          },
          context,
        )
      ).result,
    ) as { status: string; counts: { walls: number; furniture: number } }
    expect(result.status).toBe('written')
    expect(result.counts).toMatchObject({ walls: 4, furniture: 1 })
    const saved = JSON.parse(readFileSync(join(harness.root, '.toolman/su/vision_geometry.json'), 'utf8')) as {
      walls: unknown[]
    }
    expect(saved.walls).toHaveLength(4)
  })

  it('records corrections with stable ids and rejects unsupported ops', async () => {
    harness.root = mkdtempSync(join(tmpdir(), 'tm-recipe-correct-'))
    const first = JSON.parse(
      (
        await executeRecipeTool(
          task(),
          RECIPE_TOOL_NAMES.correct,
          {
            corrections: [
              { op: 'add_wall', values: { path: [[0, 0], [0, 3000]], thickness: 120 }, note: '漏识别' },
              { op: 'add_room', values: { name: '客厅', label_point: [1500, 1500] }, note: '补房间' },
              { op: 'set_wall', values: { thickness: 200 } },
              { op: 'paint_wall' },
            ],
          },
          context,
        )
      ).result,
    )
    expect(first).toMatchObject({ status: 'recorded', added: ['corr_001', 'corr_002'] })
    expect(first.rejected.map((item: { index: number }) => item.index)).toEqual([2, 3])

    const second = JSON.parse(
      (
        await executeRecipeTool(
          task(),
          RECIPE_TOOL_NAMES.correct,
          { corrections: [{ op: 'accept_issue', match: { code: 'thin_wall' } }], remove_ids: ['corr_001'] },
          context,
        )
      ).result,
    )
    expect(second).toMatchObject({ added: ['corr_003'], removed: ['corr_001'], total: 2 })
    const saved = JSON.parse(
      readFileSync(join(harness.root, '.toolman/su/interpretation_corrections.json'), 'utf8'),
    ) as { corrections: Array<{ id: string; op: string }> }
    expect(saved.corrections.map((item) => [item.id, item.op])).toEqual([
      ['corr_002', 'add_room'],
      ['corr_003', 'accept_issue'],
    ])
  })

  it('resolves created outlines into push_pull and keeps building after one floor fails', async () => {
    harness.root = mkdtempSync(join(tmpdir(), 'tm-recipe-floors-'))
    writeFileSync(join(harness.root, 'design_model.json'), JSON.stringify(twoRoomModel()))
    const calls: Array<{ tool: string; args: Record<string, unknown> }> = []
    let lines = 0
    vi.mocked(executeToolCall).mockImplementation(async (toolName: string, argsJson: string) => {
      const tool = toolName.split('__').pop()!
      calls.push({ tool, args: JSON.parse(argsJson) as Record<string, unknown> })
      if (tool === 'cleanup_model') return JSON.stringify({ status: 'success', deleted_count: 0 })
      if (tool === 'query_entities') return JSON.stringify({ entities: [] })
      if (tool === 'create_line') {
        lines += 1
        return lines === 1 ? 'Error: face not closed' : JSON.stringify({ entity_ids: [`face_${lines}`] })
      }
      return JSON.stringify({ entity_ids: ['ok'] })
    })
    const result = JSON.parse((await executeRecipeTool(task(), RECIPE_TOOL_NAMES.floors, {}, context)).result)
    expect(calls.some((call) => call.tool === 'cleanup_model')).toBe(true)
    expect(calls.some((call) => call.tool === 'delete_entity')).toBe(false)
    const pushes = calls.filter((call) => call.tool === 'push_pull')
    expect(pushes).toHaveLength(1)
    expect(pushes[0]!.args.entity_ids).toEqual(['face_2'])
    expect(result).toMatchObject({ status: 'partial', floors_created: 1, floors_expected: 2, wall_enclosed: 2 })
    expect(result.failed_steps.length).toBe(2)
  })

  it('skips creating floors when the Floors-layer query fails, to avoid stacking duplicates', async () => {
    harness.root = mkdtempSync(join(tmpdir(), 'tm-recipe-floors-query-fail-'))
    writeFileSync(join(harness.root, 'design_model.json'), JSON.stringify(twoRoomModel()))
    const calls: string[] = []
    vi.mocked(executeToolCall).mockImplementation(async (toolName: string) => {
      const tool = toolName.split('__').pop()!
      calls.push(tool)
      if (tool === 'query_entities') {
        return JSON.stringify({
          status: 'error',
          message: 'SuBridge response was lost after sending the request; execution outcome is unknown, so the write was not retried.',
        })
      }
      return JSON.stringify({ status: 'success', entity_ids: ['ok'] })
    })
    const result = JSON.parse((await executeRecipeTool(task(), RECIPE_TOOL_NAMES.floors, {}, context)).result)
    expect(calls[0]).toBe('cleanup_model')
    expect(calls.slice(1).every((name) => name === 'query_entities')).toBe(true)
    expect(calls.some((name) => name === 'create_line' || name === 'execute_bridge_operation_batch')).toBe(false)
    expect(result).toMatchObject({ status: 'failed', floors_created: 0 })
  })

  it('deletes existing Floors-layer entities before recreating contours', async () => {
    harness.root = mkdtempSync(join(tmpdir(), 'tm-recipe-floors-clean-'))
    writeFileSync(join(harness.root, 'design_model.json'), JSON.stringify(twoRoomModel()))
    const calls: string[] = []
    let floorsRemaining = true
    vi.mocked(executeToolCall).mockImplementation(async (toolName: string, argsJson: string) => {
      const tool = toolName.split('__').pop()!
      calls.push(tool)
      if (tool === 'cleanup_model') {
        const args = JSON.parse(argsJson) as { layer_names?: string[] }
        expect(args.layer_names).toEqual(['Floors'])
        return JSON.stringify({ status: 'success', deleted_count: 2 })
      }
      if (tool === 'query_entities') {
        if (!floorsRemaining) {
          return JSON.stringify({ status: 'success', entities: [], entity_ids: [] })
        }
        return JSON.stringify({
          status: 'success',
          entities: [{ entity_id: 'old_floor_1' }, { entity_id: 'old_floor_2' }],
          entity_ids: ['old_floor_1', 'old_floor_2'],
        })
      }
      if (tool === 'delete_entity') {
        const args = JSON.parse(argsJson) as { entity_ids?: string[] }
        expect(args.entity_ids).toEqual(['old_floor_1', 'old_floor_2'])
        floorsRemaining = false
        return JSON.stringify({ status: 'success', deleted: 2 })
      }
      if (tool === 'execute_bridge_operation_batch') {
        const args = JSON.parse(argsJson) as { operations_json?: string }
        const ops = JSON.parse(args.operations_json ?? '[]') as Array<{ operation_type: string }>
        expect(ops.every((op) => op.operation_type !== 'delete_entity')).toBe(true)
        expect(ops.every((op) => op.operation_type !== 'query_entities')).toBe(true)
        return JSON.stringify({
          status: 'success',
          results: ops.map((op, index) => ({
            ok: true,
            operation_type: op.operation_type,
            result: { entity_ids: [`face_${index + 1}`] },
          })),
        })
      }
      return JSON.stringify({ status: 'success', entity_ids: ['ok'] })
    })
    const result = JSON.parse((await executeRecipeTool(task(), RECIPE_TOOL_NAMES.floors, {}, context)).result)
    expect(calls[0]).toBe('cleanup_model')
    expect(calls.filter((name) => name === 'query_entities').length).toBeGreaterThanOrEqual(1)
    expect(calls.indexOf('delete_entity')).toBeGreaterThan(calls.indexOf('cleanup_model'))
    const firstGeometry = calls.findIndex(
      (name) => name === 'create_line' || name === 'execute_bridge_operation_batch',
    )
    expect(firstGeometry).toBeGreaterThan(calls.indexOf('delete_entity'))
    expect(result.floors_created).toBe(result.floors_expected)
    expect(result.status).toBe('passed')
  })

  it('pushes the nested batch entity ids and does not redraw floors when the push batch fails', async () => {
    harness.root = mkdtempSync(join(tmpdir(), 'tm-recipe-floors-batch-ids-'))
    writeFileSync(join(harness.root, 'design_model.json'), JSON.stringify(twoRoomModel()))
    const pushedIds: string[][] = []
    let createBatches = 0
    vi.mocked(executeToolCall).mockImplementation(async (toolName: string, argsJson: string) => {
      const tool = toolName.split('__').pop()!
      if (tool === 'cleanup_model') return JSON.stringify({ status: 'success', deleted_count: 0 })
      if (tool === 'query_entities') return JSON.stringify({ status: 'success', entities: [], entity_ids: [] })
      if (tool === 'create_line') throw new Error('floors must not be redrawn after the create batch')
      if (tool === 'execute_bridge_operation_batch') {
        const args = JSON.parse(argsJson) as { operations_json?: string }
        const ops = JSON.parse(args.operations_json ?? '[]') as Array<{
          operation_type: string
          payload?: { entity_ids?: string[] }
        }>
        if (ops.every((op) => op.operation_type === 'create_line')) {
          createBatches += 1
          return JSON.stringify({
            status: 'success',
            results: ops.map((_, index) => ({
              ok: true,
              result: { entity_ids: [`outline_${index + 1}`] },
            })),
          })
        }
        pushedIds.push(...ops.map((op) => op.payload?.entity_ids ?? []))
        return 'Error: batch failed: {"status":"failed","results":[]}'
      }
      return JSON.stringify({ status: 'success', entity_ids: ['ok'] })
    })
    const result = JSON.parse((await executeRecipeTool(task(), RECIPE_TOOL_NAMES.floors, {}, context)).result)
    expect(createBatches).toBe(1)
    expect(pushedIds).toEqual([['outline_1'], ['outline_2']])
    expect(result.floors_created).toBe(0)
    expect(result.status).toBe('failed')
  })

  it('returns a wall index without source metadata', async () => {
    harness.root = mkdtempSync(join(tmpdir(), 'tm-recipe-read-'))
    writeFileSync(
      join(harness.root, 'design_model.json'),
      JSON.stringify({
        walls: {
          wall_001: {
            name: '墙_001',
            path: [
              [2740.4, 4160.2, 0],
              [2740.4, 3750.2, 0],
            ],
            thickness: 120,
            height: 2700,
            source: { import_id: 'import_002', assumptions: ['long'] },
          },
        },
      }),
    )
    const result = JSON.parse(
      (await executeRecipeTool(task(), RECIPE_TOOL_NAMES.readModel, { section: 'walls' }, context)).result,
    ) as { data: Record<string, { path: number[][]; source?: unknown }> }
    expect(result.data.wall_001).toEqual({
      name: '墙_001',
      path: [
        [2740, 4160],
        [2740, 3750],
      ],
      thickness: 120,
      height: 2700,
    })
    expect(result.data.wall_001.source).toBeUndefined()
  })

  it('writes a brief design model from room sizes and refuses incomplete briefs', async () => {
    harness.root = mkdtempSync(join(tmpdir(), 'tm-recipe-brief-'))
    const ready = JSON.parse(
      (
        await executeRecipeTool(
          task(),
          RECIPE_TOOL_NAMES.writeBrief,
          { brief: '客厅 4.2×3.6，主卧 3.6×3.3，净高 2800，建模' },
          context,
        )
      ).result,
    ) as { status: string; wall_count: number }
    expect(ready.status).toBe('passed')
    expect(ready.wall_count).toBe(7)
    const index = JSON.parse(readFileSync(join(harness.root, 'design_model.json'), 'utf8')) as { kind: string; walls?: object }
    expect(index.kind).toBe('design_model_index')
    expect(index.walls).toBeUndefined()
    const architecture = JSON.parse(readFileSync(join(harness.root, 'design_architecture.json'), 'utf8')) as { walls: object }
    expect(Object.keys(architecture.walls)).toHaveLength(7)
    expect(existsSync(join(harness.root, 'design_ceiling.json'))).toBe(true)

    const blocked = JSON.parse(
      (await executeRecipeTool(task(), RECIPE_TOOL_NAMES.writeBrief, { brief: '三室两厅，帮我建模' }, context)).result,
    ) as { status: string; missing: string[] }
    expect(blocked.status).toBe('needs_input')
    expect(blocked.missing.join(' ')).toContain('净高')
  })

  it('captures room views and says they are not renders', async () => {
    harness.root = mkdtempSync(join(tmpdir(), 'tm-recipe-present-'))
    writeFileSync(
      join(harness.root, 'design_model.json'),
      JSON.stringify({
        spaces: {
          living: { name: '客厅', bounds: { min: [0, 0, 0], max: [4000, 3600, 2800] } },
          bedroom: { name: '主卧', bounds: { min: [4000, 0, 0], max: [7600, 3300, 2800] } },
        },
      }),
    )
    vi.mocked(executeToolCall).mockImplementation(async (name, args) => {
      if (String(name).endsWith('capture_design')) {
        const parsed = JSON.parse(String(args)) as { output_path?: string }
        if (parsed.output_path) {
          mkdirSync(dirname(parsed.output_path), { recursive: true })
          writeFileSync(parsed.output_path, 'png')
        }
      }
      return JSON.stringify({ status: 'ok' })
    })
    const result = JSON.parse(
      (await executeRecipeTool(task(), RECIPE_TOOL_NAMES.presentation, {}, context, { visionSupported: false })).result,
    )
    expect(result.status).toBe('passed')
    expect(result.rendered).toBe(false)
    expect(result.note).toContain('不是效果图')
    expect(result.shots.map((shot: { room: string }) => shot.room)).toEqual(['客厅', '主卧'])
    expect(existsSync(join(harness.root, 'scripts/su_phases/presentation_客厅.png'))).toBe(true)
  })

  it('places inferred switches and checks the scene names', async () => {
    harness.root = mkdtempSync(join(tmpdir(), 'tm-recipe-mep-'))
    writeFileSync(
      join(harness.root, 'design_model.json'),
      JSON.stringify({
        metadata: { ceiling_height: 2800 },
        spaces: { living_room: { name: '客厅', bounds: { min: [0, 0, 0], max: [4000, 3000, 2800] } } },
      }),
    )
    const names: string[] = []
    vi.mocked(executeToolCall).mockImplementation(async (name, args) => {
      if (String(name).endsWith('create_box')) {
        const parsed = JSON.parse(String(args)) as { name?: string }
        if (parsed.name) names.push(parsed.name)
        return JSON.stringify({ status: 'ok' })
      }
      return JSON.stringify({ status: 'ok', entities: names.map((item, index) => ({ entityID: String(index), name: item })) })
    })
    const result = JSON.parse((await executeRecipeTool(task(), RECIPE_TOOL_NAMES.mep, {}, context)).result)
    expect(result.status).toBe('passed')
    expect(names.some((item) => item.startsWith('开关_客厅'))).toBe(true)
    expect(names.some((item) => item.startsWith('插座_客厅'))).toBe(true)
    expect(result.pending_confirmation.join(' ')).toContain('推定')
  })

  it('paints walls and floors, then checks the returned materials', async () => {
    harness.root = mkdtempSync(join(tmpdir(), 'tm-recipe-finish-'))
    writeFileSync(
      join(harness.root, 'design_model.json'),
      JSON.stringify({
        ...twoRoomModel(),
        finishes: {
          walls: { name: '白墙', material_id: 'wall_white', color: '#F7F7F5' },
          floors: { name: '原木地板', material_id: 'floor_oak', color: '#C4A77D' },
        },
      }),
    )
    const scene = (painted: boolean) =>
      JSON.stringify({
        status: 'ok',
        entities: [
          {
            entityID: '11',
            name: '墙_001',
            layer: 'Walls',
            ...(painted ? { material: 'wall_white', material_color: '#F7F7F5' } : {}),
          },
          {
            entityID: '12',
            name: '地面_客厅',
            layer: 'Floors',
            ...(painted ? { material: 'floor_oak', material_color: '#C4A77D' } : {}),
          },
        ],
      })
    let queries = 0
    vi.mocked(executeToolCall).mockImplementation(async (name) => {
      if (String(name).endsWith('query_entities')) {
        queries += 1
        return scene(queries > 1)
      }
      return JSON.stringify({ status: 'ok', material_info: { applied_to: 1 } })
    })
    const result = JSON.parse((await executeRecipeTool(task(), RECIPE_TOOL_NAMES.finishes, {}, context)).result)
    expect(result.status).toBe('passed')
    expect(vi.mocked(executeToolCall).mock.calls.some((call) => String(call[0]).endsWith('apply_material'))).toBe(true)
  })

  it('reports no_zones without touching the scene when there are no rooms or ceiling zones', async () => {
    harness.root = mkdtempSync(join(tmpdir(), 'tm-recipe-ceil-'))
    writeFileSync(join(harness.root, 'design_model.json'), JSON.stringify({ walls: {} }))
    vi.mocked(executeToolCall).mockClear()
    const result = JSON.parse((await executeRecipeTool(task(), RECIPE_TOOL_NAMES.ceilings, {}, context)).result)
    expect(result.status).toBe('no_zones')
    expect(executeToolCall).not.toHaveBeenCalled()
  })

  it('waits for walls before floors when this task imported a drawing and has not executed it', async () => {
    harness.root = mkdtempSync(join(tmpdir(), 'tm-recipe-floor-order-'))
    writeFileSync(join(harness.root, 'design_model.json'), JSON.stringify({ walls: {} }))
    const step = (id: string, toolName: string, text: string): AgentTask['history'][number] => ({
      id,
      kind: 'tool',
      title: toolName,
      status: 'completed',
      retryCount: 0,
      input: { toolName, argsJson: '{}' },
      output: { text },
    })
    const imported = {
      ...task(),
      history: [step('1', 'mcp__sketchup-mcp-server__import_floorplan_to_model', '{"status":"imported","import_id":"import_001"}')],
    }
    vi.mocked(executeToolCall).mockClear()
    const result = JSON.parse((await executeRecipeTool(imported, RECIPE_TOOL_NAMES.floors, {}, context)).result)
    expect(result.status).toBe('needs_walls')
    expect(executeToolCall).not.toHaveBeenCalled()

    const built = {
      ...imported,
      history: [
        ...imported.history,
        step('2', 'mcp__sketchup-mcp-server__execute_project_model', '{"status":"success","geometry_qa":{"raw_count":26}}'),
      ],
    }
    expect(wallsMissingFromScene(built)).toBeNull()
  })

  it('records one correction per target and drops zero-length walls', async () => {
    harness.root = mkdtempSync(join(tmpdir(), 'tm-recipe-corr-'))
    const near = { near: [[0, 0], [1000, 0]] }
    const record = async (corrections: unknown[]) =>
      JSON.parse((await executeRecipeTool(task(), RECIPE_TOOL_NAMES.correct, { corrections }, context)).result)
    await record([{ op: 'set_wall', match: near, values: { thickness: 120 } }])
    const second = await record([
      { op: 'set_wall', match: near, values: { thickness: 200 } },
      { op: 'add_wall', values: { path: [[0, 0], [0, 0]] } },
    ])
    expect(second.replaced).toEqual(['corr_001'])
    expect(second.rejected).toHaveLength(1)
    expect(second.total).toBe(1)
  })
})
