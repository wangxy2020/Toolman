import { describe, expect, it } from 'vitest'

import type { AgentTask } from '@toolman/shared'

import { RECIPE_TOOL_NAMES } from './recipe-tool-names'
import { compactToolResultForModel, summarizeTurnEdits, toolResultCharLimit } from './task-agent-loop'

function ceiling(id: string, name: string) {
  return {
    entityID: id,
    type: 'group',
    layer: 'Ceilings',
    name,
    parent: '01_结构',
    material: '石膏板',
    bounding_box: { min: [240.0, 240.0, 2542.0], max: [3270.0, 1170.0, 2549.9999999999995] },
    definition_name: `TM_#${id}_bbb9`,
    attributes: { toolman_ceiling_id: `ceiling_${id}`, toolman_space_id: `space_${id}` },
  }
}

describe('compactToolResultForModel', () => {
  it('keeps every id and row of a long scene listing, dropping boxes before rows', () => {
    const walls = Array.from({ length: 87 }, (_, index) => ({
      ...ceiling(String(10600 + index), `墙_${index}`),
      layer: 'Walls',
    }))
    const raw = JSON.stringify({
      status: 'success',
      entity_ids: walls.map((item) => item.entityID),
      spatial_delta: { bounding_box: { min: [0, 0, 0], max: [1, 1, 1] } },
      entities: walls,
    })
    const tool = 'mcp__sketchup-mcp-server__query_entities'
    const parsed = JSON.parse(
      compactToolResultForModel(raw, { limit: toolResultCharLimit(tool) }).split('\n…（完整结果')[0]!,
    ) as { entity_ids: string[]; entities: Array<Record<string, unknown>> }
    expect(parsed.entity_ids).toEqual(walls.map((item) => item.entityID))
    expect(parsed.entities).toHaveLength(87)
    expect(parsed.entities[86]).toMatchObject({ id: '10686', name: '墙_86', parent: '01_结构' })
    expect(parsed.entities[0]!.bbox_mm).toBeUndefined()
  })

  it('keeps the ids and parents the model needs to act on SketchUp entities', () => {
    const ceilings = Array.from({ length: 8 }, (_, index) => ceiling(String(14600 + index), `吊顶_${index}`))
    const raw = JSON.stringify({
      operation_id: 'resolve_entities_1',
      status: 'success',
      entity_ids: ceilings.map((item) => item.entityID),
      entities: ceilings,
      count: 8,
      log: 'x'.repeat(7000),
    })
    const compact = JSON.parse(compactToolResultForModel(raw).split('\n')[0]!) as {
      entity_ids: string[]
      entities: Array<{ id: string; parent: string; bbox_mm: { min: number[] } }>
      count: number
    }
    expect(compact.entity_ids).toEqual(ceilings.map((item) => item.entityID))
    expect(compact.entities[0]).toMatchObject({ id: '14600', name: '吊顶_0', parent: '01_结构', material: '石膏板', bbox_mm: { min: [240, 240, 2542] } })
    expect(compact.count).toBe(8)
  })

  it('keeps short id lists that report what an edit actually did', () => {
    const raw = JSON.stringify({
      status: 'success',
      entity_ids: ['1'],
      material_info: { applied_ids: ['1'], not_found: ['9'], made_unique: ['1'] },
      not_deleted: ['7', '8'],
      log: 'x'.repeat(7000),
    })
    const compact = JSON.parse(compactToolResultForModel(raw).split('\n')[0]!) as Record<string, unknown>
    expect(compact.not_deleted).toEqual(['7', '8'])
    expect(compact.material_info).toEqual({ applied_ids: ['1'], not_found: ['9'], made_unique: ['1'] })
    expect(String(compact.log).length).toBeLessThanOrEqual(601)
    expect(compact.entity_ids).toEqual(['1'])
  })

  it('lists named groups and counts bare geometry', () => {
    const entities = [
      { entityID: '1', type: 'group', name: '01_结构', layer: 'Layer0' },
      ...Array.from({ length: 200 }, (_, index) => ({ entityID: String(100 + index), type: index % 2 ? 'edge' : 'face', name: '', layer: 'Layer0' })),
    ]
    const compact = JSON.parse(compactToolResultForModel(JSON.stringify({ status: 'success', entities })).split('\n')[0]!) as {
      entities: Array<{ id: string }>
      unnamed_geometry_counts: Record<string, number>
    }
    expect(compact.entities).toEqual([{ id: '1', name: '01_结构', type: 'group', layer: 'Layer0' }])
    expect(compact.unnamed_geometry_counts).toEqual({ face: 100, edge: 100 })
  })
})

describe('compactToolResultForModel on other tools', () => {
  it('keeps what a search found and says where the full result is', () => {
    const component = (id: string) => ({
      id,
      name: `Component ${id}`,
      category: 'opening',
      dimensions: { width: 700, depth: 40, height: 2100 },
      description: 'd'.repeat(400),
    })
    const raw = JSON.stringify({ query: 'door handle', count: 30, components: Array.from({ length: 30 }, (_, i) => component(`c${i}`)) })
    const [first, note] = compactToolResultForModel(raw, { file: '.toolman/tasks/t/tool-results/s.txt' }).split('\n')
    const compact = JSON.parse(first!) as { components: Array<Record<string, unknown> | string> }
    expect(compact.components[0]).toMatchObject({ id: 'c0', name: 'Component c0', dimensions: { width: 700 } })
    expect(compact.components.at(-1)).toMatch(/另有 \d+ 项/)
    expect(note).toContain('fs_read 读取 .toolman/tasks/t/tool-results/s.txt')
  })

  it('gives a skill or a file the model asked to read in full', () => {
    const skill = `# component-search\n${'正文'.repeat(5000)}\n{"example": true}`
    expect(compactToolResultForModel(skill, { limit: toolResultCharLimit(RECIPE_TOOL_NAMES.readSkill) })).toBe(skill)
    expect(toolResultCharLimit('fs_read')).toBeGreaterThan(toolResultCharLimit('mcp__sketchup-mcp-server__query_entities'))
  })

  it('does not shrink a stored result twice', () => {
    const stored = `{"status":"success"}\n…（完整结果共 9000 字符，需要时用 fs_read 读取 a.txt）`
    expect(compactToolResultForModel(stored)).toBe(stored)
  })
})

describe('compactToolResultForModel on a large scene', () => {
  it('lists the faces inside a group by material so one part can be painted', () => {
    const face = (id: string, material?: string) => ({ entityID: id, type: 'face', name: '', parent: '窗_001', material, area_m2: 1.2 })
    const raw = JSON.stringify({
      status: 'success',
      entities: [
        { entityID: '50', type: 'group', name: '窗框', parent: '窗_001', material: '铝合金' },
        face('51', '玻璃'),
        face('52', '玻璃'),
        ...Array.from({ length: 200 }, (_, index) => face(String(1000 + index))),
      ],
    })
    const compact = JSON.parse(compactToolResultForModel(raw).split('\n')[0]!) as Record<string, unknown>
    expect(compact.faces_by_material).toEqual({
      玻璃: { count: 2, ids: ['51', '52'] },
      '(无材质)': { count: 200, ids: Array.from({ length: 30 }, (_, index) => String(1000 + index)) },
    })
    expect((compact.entities as Array<Record<string, unknown>>)[0]).toMatchObject({ name: '窗框', material: '铝合金' })
  })

  it('keeps every top-level group and says where the cut rows live', () => {
    const nested = Array.from({ length: 200 }, (_, index) => ({
      entityID: String(100 + index),
      type: 'group',
      name: `地面_${index}`,
      parent: '01_结构',
    }))
    const top = ['01_结构', '02_门窗', '03_家具', '04_设备洁具'].map((name, index) => ({
      entityID: String(10 + index),
      type: 'group',
      name,
    }))
    const raw = JSON.stringify({
      status: 'success',
      entities: [...nested.slice(0, 1), top[0], ...nested.slice(1), ...top.slice(1)],
      log: 'x'.repeat(7000),
    })
    const compact = JSON.parse(compactToolResultForModel(raw).split('\n')[0]!) as {
      entities: Array<{ name: string }>
      entities_omitted: number
      omitted_by_parent: Record<string, number>
    }
    expect(compact.entities.slice(0, 4).map((row) => row.name)).toEqual(['01_结构', '02_门窗', '03_家具', '04_设备洁具'])
    expect(compact.entities_omitted).toBe(144)
    expect(compact.omitted_by_parent).toEqual({ '01_结构': 144 })
  })
})

describe('summarizeTurnEdits', () => {
  function step(id: string, toolName: string, status: 'completed' | 'failed' = 'completed') {
    return { id, kind: 'tool', title: toolName, status, retryCount: 0, input: { toolName, argsJson: '{}' } }
  }

  it('counts only completed edits made in the current turn', () => {
    const task = {
      metadata: { turnHistoryStart: 1 },
      history: [
        step('old', 'mcp__sketchup-mcp-server__delete_entity'),
        step('q', 'mcp__sketchup-mcp-server__query_entities'),
        step('g1', 'mcp__sketchup-mcp-server__create_group'),
        step('g2', 'mcp__sketchup-mcp-server__create_group', 'failed'),
        step('v', 'toolman_view_image'),
        step('f', 'toolman_finish_task'),
      ],
    } as unknown as AgentTask
    expect(summarizeTurnEdits(task)).toBe('create_group ×1')
  })

  it('is empty when the turn only read the scene', () => {
    const task = { metadata: {}, history: [step('q', 'mcp__sketchup-mcp-server__resolve_entities')] } as unknown as AgentTask
    expect(summarizeTurnEdits(task)).toBe('')
  })
})
