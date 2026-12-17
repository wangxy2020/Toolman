import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { PARSE_INTERPRETATION_PATH, runFloorplanParsePipeline, type PipelineStepRunner } from './parse-pipeline'

const TOOLS = [
  'mcp__sketchup-mcp-server__import_floorplan_to_model',
  'mcp__sketchup-mcp-server__review_import_stages',
  'mcp__sketchup-mcp-server__validate_import_source_constraints',
]

function workspace(withInterpretation: boolean): string {
  const root = mkdtempSync(join(tmpdir(), 'tm-parse-pipeline-'))
  writeFileSync(join(root, 'plan.dwg'), 'x')
  if (withInterpretation) {
    mkdirSync(join(root, '.toolman', 'su'), { recursive: true })
    mkdirSync(join(root, 'scripts', 'su_phases'), { recursive: true })
    writeFileSync(join(root, PARSE_INTERPRETATION_PATH), '{}')
  }
  return root
}

describe('floorplan parse pipeline', () => {
  it('runs vector parse, import, review and validate in order with the import id', async () => {
    const root = workspace(true)
    const calls: Array<{ name: string; args: Record<string, unknown> }> = []
    const runStep: PipelineStepRunner = async (name, args) => {
      calls.push({ name, args })
      if (name === 'toolman_floorplan_vector_parse') {
        return { failed: false, output: '已写入\n{"source_kind": "vector", "source_file": "plan.dwg", "needs_vision": false}\n' }
      }
      if (name.endsWith('import_floorplan_to_model')) return { failed: false, output: '{"status":"imported","import_id":"import_007"}' }
      if (name.endsWith('review_import_stages')) return { failed: false, output: '{"status":"complete","overall_status":"complete"}' }
      return { failed: false, output: '{"status":"passed","checked_count":3,"failure_count":0,"failures":[]}' }
    }

    const result = JSON.parse(await runFloorplanParsePipeline({ workingDirectory: root, toolNames: TOOLS, runStep }))

    expect(calls.map((call) => call.name.split('__').pop())).toEqual([
      'toolman_floorplan_vector_parse',
      'import_floorplan_to_model',
      'review_import_stages',
      'validate_import_source_constraints',
    ])
    expect(calls[1]!.args).toMatchObject({
      source_path: join(root, 'plan.dwg'),
      source_interpretation_path: PARSE_INTERPRETATION_PATH,
      overwrite: true,
    })
    expect(calls[2]!.args.import_id).toBe('import_007')
    expect(calls[3]!.args.import_id).toBe('import_007')
    expect(result.status).toBe('passed')
  })

  it('does not import the previous DWG model when the parse is a raster image', async () => {
    const root = workspace(true)
    writeFileSync(
      join(root, 'scripts/su_phases/floorplan_parse.json'),
      JSON.stringify({ source_kind: 'raster', modeling_allowed: false, needs_vision: true }),
    )
    const calls: string[] = []
    const result = JSON.parse(
      await runFloorplanParsePipeline({
        workingDirectory: root,
        toolNames: TOOLS,
        runStep: async (name) => {
          calls.push(name)
          return {
            failed: false,
            output: '{"source_kind":"raster","modeling_allowed":false,"needs_vision":true,"source_file":"floor plan3.jpg"}',
          }
        },
      }),
    )
    expect(calls).toEqual(['toolman_floorplan_vector_parse'])
    expect(result.status).toBe('needs_vision')
    expect(result.measurement).toBe('ocr_inventory')
  })

  it('stops after vector parse when no interpretation was written', async () => {
    const calls: string[] = []
    const result = JSON.parse(
      await runFloorplanParsePipeline({
        workingDirectory: workspace(false),
        toolNames: TOOLS,
        runStep: async (name) => {
          calls.push(name)
          return { failed: false, output: '无输出' }
        },
      }),
    )
    expect(calls).toEqual(['toolman_floorplan_vector_parse'])
    expect(result).toMatchObject({ status: 'failed', stage: 'vector_parse' })
  })

  it('reports needs_review when review is not complete', async () => {
    const result = JSON.parse(
      await runFloorplanParsePipeline({
        workingDirectory: workspace(true),
        toolNames: TOOLS,
        runStep: async (name) => {
          if (name.endsWith('import_floorplan_to_model')) return { failed: false, output: '{"import_id":"import_001"}' }
          if (name.endsWith('review_import_stages')) return { failed: false, output: '{"overall_status":"needs_review"}' }
          if (name.endsWith('validate_import_source_constraints')) return { failed: false, output: '{"status":"passed"}' }
          return { failed: false, output: '{"source_kind": "vector", "source_file": "plan.dwg"}' }
        },
      }),
    )
    expect(result.status).toBe('needs_review')
  })

  it('holds the parse for review when the vector self-check reports a blocker', async () => {
    const root = workspace(true)
    writeFileSync(
      join(root, PARSE_INTERPRETATION_PATH),
      JSON.stringify({
        quality_issues: [
          { code: 'too_few_walls', severity: 'blocker', message: '只识别到 2 段墙' },
          { code: 'thin_wall', severity: 'warning', message: '墙_003 厚度 50mm' },
          { code: 'absorbed_sliver_wall', severity: 'info', message: '已并入厚墙' },
        ],
      }),
    )
    const result = JSON.parse(
      await runFloorplanParsePipeline({
        workingDirectory: root,
        toolNames: TOOLS,
        runStep: async (name) => {
          if (name.endsWith('import_floorplan_to_model')) return { failed: false, output: '{"import_id":"import_001"}' }
          if (name.endsWith('review_import_stages')) return { failed: false, output: '{"overall_status":"complete"}' }
          if (name.endsWith('validate_import_source_constraints')) return { failed: false, output: '{"status":"passed"}' }
          return { failed: false, output: '{"source_kind": "vector", "source_file": "plan.dwg"}' }
        },
      }),
    )
    expect(result.status).toBe('needs_review')
    expect(result.quality).toMatchObject({
      blockers: ['只识别到 2 段墙'],
      pending: ['墙_003 厚度 50mm'],
      auto_fixed_count: 1,
    })
  })
})
