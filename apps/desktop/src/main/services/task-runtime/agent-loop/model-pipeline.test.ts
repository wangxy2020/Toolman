import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { expectedBridgeVersion, runFloorplanModelPipeline } from './model-pipeline'
import type { PipelineStepRunner } from './parse-pipeline'

const TOOLS = [
  'mcp__sketchup-mcp-server__execute_project_model',
  'mcp__sketchup-mcp-server__verify_scene_against_design_model',
  'mcp__sketchup-mcp-server__capture_design',
  'mcp__sketchup-mcp-server__organize_project_entities',
]

function project(model: Record<string, unknown>): string {
  const root = mkdtempSync(join(tmpdir(), 'tm-model-pipeline-'))
  writeFileSync(join(root, 'design_model.json'), JSON.stringify(model))
  return root
}

const OK_OUTPUT: Record<string, string> = {
  execute_project_model: '{"status":"success"}',
  verify_scene_against_design_model: '{"status":"passed"}',
  toolman_wall_contour_floors: '{"status":"needs_confirmation","floors_created":3}',
  toolman_ceiling_zones: '{"status":"passed","ceilings_created":1}',
  organize_project_entities: '{"status":"success"}',
}

function runner(calls: string[], overrides: Record<string, string> = {}): PipelineStepRunner {
  return async (name) => {
    const short = name.split('__').pop()!
    calls.push(short)
    return { failed: false, output: overrides[short] ?? OK_OUTPUT[short] ?? '{"status":"ok"}' }
  }
}

describe('floorplan model pipeline', () => {
  it('executes confirmed design_model data in fixed order and ends at the capture check', async () => {
    const root = project({ walls: { w1: {} }, ceiling_zones: { ceiling_001: { bottom_mm: 2400 } } })
    const calls: string[] = []
    const result = JSON.parse(await runFloorplanModelPipeline({ workingDirectory: root, toolNames: TOOLS, runStep: runner(calls) }))
    expect(calls).toEqual([
      'execute_project_model',
      'toolman_wall_contour_floors',
      'toolman_ceiling_zones',
      'organize_project_entities',
      'verify_scene_against_design_model',
    ])
    expect(result.status).toBe('passed')
  })

  it('applies the user size before execute when it conflicts with the drawing', async () => {
    const root = project({
      metadata: { ceiling_height: 2600 },
      walls: { east: { path: [[4000, 0, 0], [4000, 3000, 0]], height: 2600 } },
      spaces: { living: { name: '客厅', bounds: { min: [0, 0, 0], max: [4000, 3000, 2600] } } },
    })
    const result = JSON.parse(
      await runFloorplanModelPipeline({
        workingDirectory: root,
        toolNames: TOOLS,
        requirementsText: '客厅 4.2×3.0，净高 2800',
        runStep: runner([], {
          toolman_place_mep: '{"status":"passed"}',
          toolman_capture_presentation: '{"status":"passed","shots":[]}',
          toolman_export_walkthrough: '{"status":"passed"}',
        }),
      }),
    )
    const saved = JSON.parse(readFileSync(join(root, 'design_model.json'), 'utf8')) as {
      metadata?: { size_conflicts?: Array<{ target: string }> }
    }
    expect(saved.metadata?.size_conflicts?.some((item) => item.target === '客厅开间')).toBe(true)
    expect(String(result.warnings?.join(' ') ?? '')).toContain('用户尺寸')
  })

  it('places switches, sockets and pipes before grouping when the user asked for them', async () => {
    const root = project({
      walls: { w1: {} },
      spaces: { living_room: { name: '客厅', bounds: { min: [0, 0, 0], max: [4000, 3000, 2800] } } },
    })
    const calls: string[] = []
    const result = JSON.parse(
      await runFloorplanModelPipeline({
        workingDirectory: root,
        toolNames: TOOLS,
        includeMep: true,
        includePresentation: true,
        runStep: runner(calls, {
          toolman_place_mep: '{"status":"passed","device_count":3,"pipe_count":1}',
          toolman_capture_presentation: '{"status":"passed","rendered":false,"shots":[{"room":"客厅","path":"scripts/su_phases/presentation_客厅.png"}]}',
          toolman_export_walkthrough: '{"status":"passed","path":"scripts/su_phases/walkthrough.mp4","duration_sec":2}',
        }),
      }),
    )
    expect(calls).toContain('toolman_place_mep')
    expect(calls.indexOf('toolman_place_mep')).toBeLessThan(calls.indexOf('organize_project_entities'))
    expect(calls).toContain('toolman_capture_presentation')
    expect(calls).toContain('toolman_export_walkthrough')
    expect(result.status).toBe('passed')
  })

  it('does not place lights or export a walkthrough when the user asked only for walls, floors and openings', async () => {
    const root = project({
      walls: { w1: {} },
      spaces: { living_room: { name: '客厅', bounds: { min: [0, 0, 0], max: [4000, 3000, 2800] } } },
    })
    const calls: string[] = []
    const result = JSON.parse(
      await runFloorplanModelPipeline({
        workingDirectory: root,
        toolNames: TOOLS,
        runStep: runner(calls),
      }),
    )
    expect(calls).not.toContain('toolman_place_mep')
    expect(calls).not.toContain('toolman_capture_presentation')
    expect(calls).not.toContain('toolman_export_walkthrough')
    expect(result.status).toBe('passed')
  })

  it('applies recorded finishes after grouping and before the scene check', async () => {
    const root = project({
      walls: { w1: {} },
      finishes: {
        walls: { name: '白墙', material_id: 'wall_white', color: '#F7F7F5' },
        floors: { name: '原木地板', material_id: 'floor_oak', color: '#C4A77D' },
      },
    })
    const calls: string[] = []
    const result = JSON.parse(
      await runFloorplanModelPipeline({
        workingDirectory: root,
        toolNames: TOOLS,
        runStep: runner(calls, { toolman_apply_finishes: '{"status":"passed"}' }),
      }),
    )
    expect(calls.indexOf('toolman_apply_finishes')).toBeGreaterThan(calls.indexOf('organize_project_entities'))
    expect(calls.indexOf('toolman_apply_finishes')).toBeLessThan(calls.indexOf('verify_scene_against_design_model'))
    expect(result.status).toBe('passed')
  })

  it('places parsed furniture before grouping when the design model has furniture', async () => {
    const root = project({
      walls: { w1: {} },
      components: { furn_001: { name: '沙发', layer: 'Furniture' } },
    })
    const calls: string[] = []
    const result = JSON.parse(
      await runFloorplanModelPipeline({
        workingDirectory: root,
        toolNames: [...TOOLS, 'mcp__sketchup-mcp-server__place_parsed_furniture'],
        runStep: runner(calls, { place_parsed_furniture: '{"status":"success","placed_count":1}' }),
      }),
    )
    expect(calls).toContain('place_parsed_furniture')
    expect(calls.indexOf('place_parsed_furniture')).toBeLessThan(calls.indexOf('organize_project_entities'))
    expect(result.status).toBe('passed')
  })

  it('passes clean_before_execute when running execute_project_model', async () => {
    const root = project({ walls: { w1: {} } })
    const argsLog: Array<{ name: string; args: Record<string, unknown> }> = []
    const result = JSON.parse(
      await runFloorplanModelPipeline({
        workingDirectory: root,
        toolNames: TOOLS,
        runStep: async (name, args) => {
          argsLog.push({ name: name.split('__').pop()!, args })
          const short = name.split('__').pop()!
          return { failed: false, output: OK_OUTPUT[short] ?? '{"status":"ok"}' }
        },
      }),
    )
    expect(result.status).toBe('passed')
    expect(argsLog.find((row) => row.name === 'execute_project_model')?.args).toMatchObject({
      clean_before_execute: true,
    })
  })

  it('treats organize already_organized as success and continues', async () => {
    const root = project({ walls: { w1: {} } })
    const calls: string[] = []
    const organizeArgs: Array<Record<string, unknown>> = []
    const result = JSON.parse(
      await runFloorplanModelPipeline({
        workingDirectory: root,
        toolNames: TOOLS,
        runStep: async (name, args) => {
          const short = name.split('__').pop()!
          calls.push(short)
          if (short === 'organize_project_entities') organizeArgs.push(args)
          return {
            failed: false,
            output:
              short === 'organize_project_entities'
                ? '{"status":"skipped","reason":"already_organized","organization":{"leaf_count":70}}'
                : (OK_OUTPUT[short] ?? '{"status":"ok"}'),
          }
        },
      }),
    )
    expect(calls).toContain('verify_scene_against_design_model')
    expect(organizeArgs[0]?.force).toBe(true)
    expect(result.status).toBe('passed')
  })

  it('skips execute/floors when geometry was already built', async () => {
    const root = project({ walls: { w1: {} } })
    const calls: string[] = []
    const result = JSON.parse(
      await runFloorplanModelPipeline({
        workingDirectory: root,
        toolNames: TOOLS,
        skipGeometry: true,
        runStep: runner(calls),
      }),
    )
    expect(calls).not.toContain('execute_project_model')
    expect(calls).not.toContain('toolman_wall_contour_floors')
    expect(calls).toContain('organize_project_entities')
    expect(calls).toContain('verify_scene_against_design_model')
    expect(result.status).toBe('passed')
    expect(result.geometry_ready).toBe(true)
  })

  it('rebuilds geometry when skipGeometry but organize finds an empty scene', async () => {
    const root = project({ walls: { w1: {} } })
    const calls: string[] = []
    let organizeCalls = 0
    const result = JSON.parse(
      await runFloorplanModelPipeline({
        workingDirectory: root,
        toolNames: TOOLS,
        skipGeometry: true,
        runStep: async (name) => {
          const short = name.split('__').pop()!
          calls.push(short)
          if (short === 'organize_project_entities') {
            organizeCalls += 1
            if (organizeCalls === 1) {
              return {
                failed: true,
                output:
                  '{"status":"failed","error":"No entities with entity_id to organize. Run execute_project_model first."}',
              }
            }
          }
          return { failed: false, output: OK_OUTPUT[short] ?? '{"status":"ok"}' }
        },
      }),
    )
    expect(calls.filter((name) => name === 'organize_project_entities')).toHaveLength(2)
    expect(calls).toContain('execute_project_model')
    expect(calls).toContain('toolman_wall_contour_floors')
    expect(result.status).toBe('passed')
    expect(result.geometry_ready).toBe(true)
  })

  it('accepts floor recipe partial when every expected floor was created', async () => {
    const root = project({ walls: { w1: {} } })
    const calls: string[] = []
    const result = JSON.parse(
      await runFloorplanModelPipeline({
        workingDirectory: root,
        toolNames: TOOLS,
        runStep: runner(calls, {
          toolman_wall_contour_floors:
            '{"status":"partial","floors_created":8,"floors_expected":8,"warnings":["open room"]}',
        }),
      }),
    )
    expect(calls).toContain('organize_project_entities')
    expect(result.status).toBe('passed')
  })

  it('stops at the first failed step and hands the rest to the model', async () => {
    const root = project({ walls: { w1: {} } })
    const calls: string[] = []
    const result = JSON.parse(
      await runFloorplanModelPipeline({
        workingDirectory: root,
        toolNames: TOOLS,
        runStep: runner(calls, { verify_scene_against_design_model: '{"status":"failed","missing_count":2}' }),
      }),
    )
    expect(calls.at(-1)).toBe('verify_scene_against_design_model')
    expect(calls).not.toContain('capture_design')
    expect(result).toMatchObject({
      status: 'needs_model',
      failed_stage: 'verify_scene_against_design_model',
      geometry_ready: true,
    })
  })

  it('still captures when verify compared the scene and found a mismatch', async () => {
    const root = project({ walls: { w1: {} } })
    const calls: string[] = []
    const result = JSON.parse(
      await runFloorplanModelPipeline({
        workingDirectory: root,
        toolNames: TOOLS,
        runStep: runner(calls, {
          verify_scene_against_design_model:
            '{"status":"failed","missing":[{"kind":"ceiling","id":"ceiling_001","name":"吊顶_ceiling_001"}],"bbox_mismatch":[]}',
        }),
      }),
    )
    expect(calls).not.toContain('capture_design')
    expect(result.status).toBe('passed')
    expect(result.warnings.join(' ')).toContain('吊顶_ceiling_001')
  })

  it('refuses to model a leftover CAD design when the current drawing is an image without walls', async () => {
    const root = project({ walls: { w1: {} } })
    const { mkdirSync } = await import('node:fs')
    mkdirSync(join(root, 'scripts', 'su_phases'), { recursive: true })
    writeFileSync(join(root, 'scripts/su_phases/floorplan_parse.json'), JSON.stringify({ source_kind: 'raster', modeling_allowed: false }))
    writeFileSync(
      join(root, 'scripts/su_phases/source_interpretation.json'),
      JSON.stringify({ strategy: 'raster_inventory_only', modeling_allowed: false, walls: [] }),
    )
    const calls: string[] = []
    const result = JSON.parse(await runFloorplanModelPipeline({ workingDirectory: root, toolNames: TOOLS, runStep: runner(calls) }))
    expect(calls).toEqual([])
    expect(result.status).toBe('needs_model')
    expect(String(result.reason)).toContain('本次图片还没有生成墙体')
  })

  it('stops modeling when the running bridge version differs from the program', async () => {
    const root = project({ walls: { w1: {} } })
    const calls: string[] = []
    const tools = [...TOOLS, 'mcp__sketchup-mcp-server__get_bridge_info']
    const result = JSON.parse(
      await runFloorplanModelPipeline({
        workingDirectory: root,
        toolNames: tools,
        runStep: runner(calls, { get_bridge_info: '{"status":"ok","version":"1.1.0"}' }),
      }),
    )
    expect(calls).toEqual(['get_bridge_info'])
    expect(result.status).toBe('needs_model')
    expect(String(result.reason)).toContain('1.1.0')
    expect(String(result.reason)).toContain(expectedBridgeVersion())
  })

  it('retries organize after a lost receipt when the bridge still answers', async () => {
    const root = project({ walls: { w1: {} } })
    const calls: string[] = []
    let organizeCalls = 0
    const tools = [...TOOLS, 'mcp__sketchup-mcp-server__get_bridge_info']
    const result = JSON.parse(
      await runFloorplanModelPipeline({
        workingDirectory: root,
        toolNames: tools,
        runStep: async (name) => {
          const short = name.split('__').pop()!
          calls.push(short)
          if (short === 'organize_project_entities') {
            organizeCalls += 1
            if (organizeCalls === 1) {
              return {
                failed: true,
                output:
                  'Error: SuBridge response was lost after sending the request; execution outcome is unknown, so the write was not retried.',
              }
            }
          }
          if (short === 'get_bridge_info') {
            return { failed: false, output: JSON.stringify({ status: 'ok', version: expectedBridgeVersion() }) }
          }
          return { failed: false, output: OK_OUTPUT[short] ?? '{"status":"ok"}' }
        },
      }),
    )
    expect(calls.filter((name) => name === 'organize_project_entities')).toHaveLength(2)
    expect(calls).toContain('verify_scene_against_design_model')
    expect(calls).not.toContain('capture_design')
    expect(result.status).toBe('passed')
    expect(result.warnings.join(' ')).toContain('分组回执丢失')
  })

  it('does not treat a lost organize receipt as a disconnected bridge', async () => {
    const root = project({ walls: { w1: {} } })
    const calls: string[] = []
    const result = JSON.parse(
      await runFloorplanModelPipeline({
        workingDirectory: root,
        toolNames: TOOLS,
        runStep: async (name) => {
          const short = name.split('__').pop()!
          calls.push(short)
          if (short === 'organize_project_entities') {
            return {
              failed: true,
              output:
                'Error: SuBridge response was lost after sending the request; execution outcome is unknown, so the write was not retried.',
            }
          }
          return { failed: false, output: OK_OUTPUT[short] ?? '{"status":"ok"}' }
        },
      }),
    )
    expect(calls.filter((name) => name === 'organize_project_entities')).toHaveLength(2)
    expect(calls).not.toContain('verify_scene_against_design_model')
    expect(result).toMatchObject({
      status: 'needs_model',
      failed_stage: 'organize_project_entities',
      geometry_ready: true,
    })
    expect(String(result.next_step)).toContain('不要 force_rebuild')
    expect(String(result.next_step)).not.toContain('桥接未连接')
  })

  it('leaves all work to the model when the parse data is unusable', async () => {
    const root = project({ walls: {}, metadata: { geometry_qa: { passed: false } } })
    const calls: string[] = []
    const result = JSON.parse(await runFloorplanModelPipeline({ workingDirectory: root, toolNames: TOOLS, runStep: runner(calls) }))
    expect(calls).toEqual([])
    expect(result.status).toBe('needs_model')
    expect(result.blockers).toContain('design_model 里没有墙体')
    expect(String(result.next_step)).toContain('toolman_floorplan_model_pipeline')
  })
})
