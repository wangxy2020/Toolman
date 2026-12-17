import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

import type { AgentTask, TaskStepRecord } from '@toolman/shared'

const root = mkdtempSync(join(tmpdir(), 'tm-gate-'))
mkdirSync(join(root, 'scripts', 'su_phases'), { recursive: true })
mkdirSync(join(root, '.toolman', 'su'), { recursive: true })

vi.mock('../task-workspace.service', () => ({
  resolveTaskToolWorkingDirectory: vi.fn(() => root),
}))

import { evaluateCompletionGate } from './completion-gate'

function step(toolName: string, text: string): TaskStepRecord {
  return {
    id: `${toolName}-${Math.random().toString(16).slice(2)}`,
    kind: 'tool',
    title: toolName,
    status: 'completed',
    retryCount: 0,
    input: { toolName: `mcp__sketchup-mcp-server__${toolName}`, argsJson: '{}' },
    output: { text },
  }
}

function task(history: TaskStepRecord[], goal: string, metadata: Record<string, unknown> = {}): AgentTask {
  return {
    id: '550e8400-e29b-41d4-a716-446655440012',
    workspaceId: '00000000-0000-0000-0000-000000000002',
    title: goal,
    goal,
    status: 'executing',
    retryCount: 0,
    history,
    budget: {
      preset: 'local',
      maxPlannerTokens: 8000,
      maxExecutorTokensPerStep: 4000,
      maxReflectionTokens: 4000,
      maxTotalTokens: 120_000,
      maxSteps: 32,
      used: { planner: 0, executor: 0, reflection: 0, total: 0 },
    },
    metadata,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    workspaceRoot: root,
  }
}

describe('completion gate', () => {
  it('keeps a parse open when review is needs_review', () => {
    writeFileSync(join(root, 'scripts/su_phases/floorplan_parse_report.md'), '# 识别报告\n墙 12\n')
    writeFileSync(
      join(root, 'design_model.json'),
      JSON.stringify({ walls: { w1: {} }, openings: {}, metadata: { geometry_qa: { passed: true } } }),
    )
    const gate = evaluateCompletionGate(
      task(
        [
          step('bash', 'floorplan_parse_report.md'),
          step('review_import_stages', '{"status":"needs_review"}'),
          step('validate_import_source_constraints', '{"status":"passed"}'),
        ],
        '解析这张平面图并写识别报告',
      ),
    )
    expect(gate.ok).toBe(false)
    expect(gate.gaps.join(' ')).toContain('needs_review')
    expect(gate.awaitingConfirm).toBe(false)
  })

  it('fails constraint validation and zero doors when swing arcs exist', () => {
    writeFileSync(join(root, 'scripts/su_phases/floorplan_parse_report.md'), '# 识别报告\n')
    writeFileSync(
      join(root, 'scripts/su_phases/source_interpretation.json'),
      JSON.stringify({ wall_face_pairing: { door_swing_arc_count: 3 }, needs_vision: false }),
    )
    writeFileSync(
      join(root, 'design_model.json'),
      JSON.stringify({ walls: { w1: {} }, openings: {}, metadata: { geometry_qa: { passed: true } } }),
    )
    const gate = evaluateCompletionGate(
      task(
        [
          step('bash', 'floorplan_parse_report.md'),
          step('review_import_stages', '{"status":"complete"}'),
          step('validate_import_source_constraints', '{"status":"failed"}'),
        ],
        '解析这张平面图并写识别报告',
      ),
    )
    expect(gate.ok).toBe(false)
    expect(gate.gaps.join('\n')).toContain('源约束校验状态为 failed')
    expect(gate.gaps.join('\n')).not.toContain('validate_import_source_constraints 调用失败')
  })

  it('requires a vision read for raster drawings', () => {
    writeFileSync(join(root, 'scripts/su_phases/floorplan_parse_report.md'), '# 识别报告\n')
    writeFileSync(
      join(root, 'scripts/su_phases/source_interpretation.json'),
      JSON.stringify({ needs_vision: true, modeling_allowed: false, strategy: 'raster_inventory_only' }),
    )
    writeFileSync(
      join(root, 'scripts/su_phases/floorplan_parse.json'),
      JSON.stringify({ source_kind: 'raster', modeling_allowed: false }),
    )
    writeFileSync(
      join(root, 'design_model.json'),
      JSON.stringify({
        walls: { w1: {} },
        openings: { d1: { type: 'door' } },
        metadata: { geometry_qa: { passed: true } },
      }),
    )
    const gate = evaluateCompletionGate(
      task(
        [
          step('bash', 'floorplan_parse_report.md'),
          step('review_import_stages', '{"status":"complete"}'),
          step('validate_import_source_constraints', '{"status":"passed"}'),
        ],
        '解析这张扫描平面图',
      ),
    )
    expect(gate.gaps.join(' ')).toContain('toolman_view_image')
    expect(gate.gaps.join(' ')).not.toContain('design_model.json 不存在')
  })

  it('keeps a viewed image open until walls are imported for the QA preview', () => {
    writeFileSync(join(root, 'scripts/su_phases/floorplan_parse_report.md'), '# 识别报告\n')
    writeFileSync(
      join(root, 'scripts/su_phases/source_interpretation.json'),
      JSON.stringify({ needs_vision: true, modeling_allowed: false, strategy: 'raster_inventory_only', walls: [] }),
    )
    writeFileSync(
      join(root, 'scripts/su_phases/floorplan_parse.json'),
      JSON.stringify({ source_kind: 'raster', modeling_allowed: false }),
    )
    const gate = evaluateCompletionGate(
      task(
        [step('toolman_floorplan_parse_pipeline', '{"status":"needs_vision"}')],
        '解析这张扫描平面图',
        { floorplanVisionReviewed: true },
      ),
    )
    expect(gate.ok).toBe(false)
    expect(gate.gaps.join(' ')).toContain('QA 预览')
  })

  it('keeps a raster parse open until rooms, openings, and furniture are completed', () => {
    writeFileSync(join(root, 'scripts/su_phases/floorplan_parse_report.md'), '# 识别报告\n')
    writeFileSync(
      join(root, 'scripts/su_phases/floorplan_parse.json'),
      JSON.stringify({ source_kind: 'raster', modeling_allowed: true }),
    )
    writeFileSync(
      join(root, 'scripts/su_phases/source_interpretation.json'),
      JSON.stringify({
        needs_vision: false,
        modeling_allowed: true,
        strategy: 'raster_vision_geometry',
        walls: [{}, {}, {}, {}, {}],
        rooms: [],
        openings: [],
        furniture: [],
      }),
    )
    writeFileSync(
      join(root, 'design_model.json'),
      JSON.stringify({ walls: { w1: {} }, openings: {}, metadata: { geometry_qa: { passed: true } } }),
    )
    const history = [
      step('toolman_floorplan_parse_pipeline', '{"status":"passed"}'),
      step('review_import_stages', '{"status":"complete"}'),
      step('validate_import_source_constraints', '{"status":"passed"}'),
    ]
    const missing = evaluateCompletionGate(task(history, '解析这张扫描平面图', { floorplanVisionReviewed: true }))
    expect(missing.gaps.join('\n')).toMatch(/房间/)
    expect(missing.gaps.join('\n')).toMatch(/门窗/)
    expect(missing.gaps.join('\n')).toMatch(/家具/)

    writeFileSync(
      join(root, 'scripts/su_phases/source_interpretation.json'),
      JSON.stringify({
        needs_vision: false,
        modeling_allowed: true,
        strategy: 'raster_vision_geometry',
        walls: [{}, {}, {}, {}, {}],
        rooms: [{ name: '客厅' }],
        openings: [{ type: 'door' }],
        furniture: [],
      }),
    )
    writeFileSync(
      join(root, '.toolman/su/interpretation_corrections.json'),
      JSON.stringify({ corrections: [{ id: 'corr_001', op: 'accept_issue', note: '图上没有家具' }] }),
    )
    const accepted = evaluateCompletionGate(task(history, '解析这张扫描平面图', { floorplanVisionReviewed: true }))
    expect(accepted.gaps.join('\n')).not.toMatch(/家具/)

    writeFileSync(
      join(root, 'scripts/su_phases/source_interpretation.json'),
      JSON.stringify({
        needs_vision: false,
        modeling_allowed: true,
        strategy: 'raster_vision_geometry',
        walls: [
          { path: [[0, 0], [1000, 0]] },
          { path: [[2000, 0], [3000, 0]] },
          { path: [[0, 2000], [1000, 2000]] },
          { path: [[2000, 2000], [3000, 2000]] },
        ],
        rooms: [{ name: '客厅' }],
        openings: [{ type: 'door' }],
        furniture: [{ name: '沙发' }],
      }),
    )
    const disconnected = evaluateCompletionGate(task(history, '解析这张扫描平面图', { floorplanVisionReviewed: true }))
    expect(disconnected.gaps.join('\n')).toMatch(/端点没有相接/)
  })

  it('does not finish a drawing-to-model task after parse alone', () => {
    writeFileSync(join(root, 'scripts/su_phases/floorplan_parse_report.md'), '# 识别报告\n墙 12\n')
    writeFileSync(
      join(root, 'design_model.json'),
      JSON.stringify({ walls: { w1: {} }, openings: { d1: { type: 'door' } }, metadata: { geometry_qa: { passed: true } } }),
    )
    const gate = evaluateCompletionGate(
      task(
        [
          step('bash', 'floorplan_parse_report.md'),
          step('review_import_stages', '{"status":"complete"}'),
          step('validate_import_source_constraints', '{"status":"passed"}'),
          step('toolman_view_image', '{"status":"ok"}'),
        ],
        '工作区中有一份PLY.dwg图纸，按图纸建模。',
        { floorplanVisionReviewed: true },
      ),
    )
    expect(gate.ok).toBe(false)
    expect(gate.awaitingConfirm).toBe(false)
    expect(gate.gaps.join('\n')).toMatch(/execute_project_model|建模/)
  })

  it('reports SketchUp bridge down instead of asking to rewrite design_model', () => {
    writeFileSync(
      join(root, 'design_model.json'),
      JSON.stringify({ walls: { w1: {} }, spaces: { s1: {} }, metadata: { geometry_qa: { passed: true } } }),
    )
    const failedExecute: TaskStepRecord = {
      ...step(
        'execute_project_model',
        '{"status":"error","message":"Project execution failed: Failed to connect after 3 attempts: [Errno 61] Connection refused"}',
      ),
      status: 'failed',
    }
    const gate = evaluateCompletionGate(
      task([failedExecute], '按解析结果建模', { floorplanModelVisionReviewed: true }),
    )
    expect(gate.ok).toBe(false)
    expect(gate.gaps.join(' ')).toContain('桥接未连接')
    expect(gate.gaps.join(' ')).not.toContain('先修正 design_model')
  })

  it('fails modeling when scene reconciliation fails', () => {
    writeFileSync(join(root, 'scripts/su_phases/model_capture.png'), 'png')
    const gate = evaluateCompletionGate(
      task(
        [
          step('execute_project_model', '{"status":"success"}'),
          step('toolman_wall_contour_floors', '{"status":"passed","floors_created":2}'),
          step('organize_project_entities', '{"status":"success"}'),
          step('verify_scene_against_design_model', '{"status":"failed","missing_count":2}'),
          step('capture_design', '{"status":"ok","output_path":"scripts/su_phases/model_capture.png"}'),
        ],
        '按解析结果建模',
        { floorplanModelVisionReviewed: true },
      ),
    )
    expect(gate.ok).toBe(false)
    expect(gate.gaps.join(' ')).toContain('对账未通过')
  })

  it('reports a lost organize receipt instead of saying organize was never called', () => {
    writeFileSync(
      join(root, 'design_model.json'),
      JSON.stringify({ walls: { w1: {} }, spaces: { s1: {} }, metadata: { geometry_qa: { passed: true } } }),
    )
    writeFileSync(join(root, 'scripts/su_phases/model_capture.png'), 'png')
    const lostOrganize: TaskStepRecord = {
      ...step(
        'organize_project_entities',
        'Error: SuBridge response was lost after sending the request; execution outcome is unknown, so the write was not retried.',
      ),
      status: 'failed',
    }
    const gate = evaluateCompletionGate(
      task(
        [
          step('execute_project_model', '{"status":"success"}'),
          step('toolman_wall_contour_floors', '{"status":"passed","floors_created":2}'),
          lostOrganize,
        ],
        '按解析结果建模',
        { floorplanModelVisionReviewed: true },
      ),
    )
    expect(gate.ok).toBe(false)
    expect(gate.gaps.join(' ')).toContain('回执丢失')
    expect(gate.gaps.join(' ')).not.toContain('还没有调用 organize_project_entities')
    expect(gate.gaps.join(' ')).not.toContain('桥接未连接')
  })

  it('treats SketchUp bridge timeout as bridge failure, not missing/bbox mismatch', () => {
    writeFileSync(join(root, 'scripts/su_phases/model_capture.png'), 'png')
    const gate = evaluateCompletionGate(
      task(
        [
          step('execute_project_model', '{"status":"success"}'),
          step('toolman_wall_contour_floors', '{"status":"passed","floors_created":2}'),
          step('organize_project_entities', '{"status":"success"}'),
          step(
            'verify_scene_against_design_model',
            '{"status":"error","message":"SketchUp bridge query failed: response was lost"}',
          ),
          step('capture_design', '{"status":"ok","output_path":"scripts/su_phases/model_capture.png"}'),
        ],
        '按解析结果建模',
        { floorplanModelVisionReviewed: true },
      ),
    )
    expect(gate.ok).toBe(false)
    expect(gate.gaps.join(' ')).toContain('桥接超时')
    expect(gate.gaps.join(' ')).not.toContain('missing / bbox_mismatch')
  })

  it('lets a model without vision finish geometry and record the missing view', () => {
    writeFileSync(join(root, 'scripts/su_phases/model_capture.png'), 'png')
    const gate = evaluateCompletionGate(
      task(
        [
          step('execute_project_model', '{"status":"success"}'),
          step('toolman_wall_contour_floors', '{"status":"passed","floors_created":2}'),
          step('organize_project_entities', '{"status":"success"}'),
          step('verify_scene_against_design_model', '{"status":"passed"}'),
          step('get_scene_info', '{"status":"ok"}'),
          step('capture_design', '{"status":"ok","output_path":"scripts/su_phases/model_capture.png"}'),
        ],
        '按解析结果建模',
        { floorplanModelVisionUnsupported: true },
      ),
    )
    expect(gate.gaps.join('\n')).not.toContain('toolman_view_image')
  })

  it('fails modeling when floors or grouping are missing', () => {
    writeFileSync(join(root, 'scripts/su_phases/model_capture.png'), 'png')
    const gate = evaluateCompletionGate(
      task(
        [
          step('execute_project_model', '{"status":"success"}'),
          step('capture_design', '{"status":"ok","output_path":"scripts/su_phases/model_capture.png"}'),
          step('verify_scene_against_design_model', '{"status":"passed"}'),
          step('get_scene_info', '{"status":"ok"}'),
          step('review_model_against_import_source', '{"status":"passed"}'),
        ],
        '按解析结果建模',
        { floorplanModelVisionReviewed: true },
      ),
    )
    expect(gate.ok).toBe(false)
    expect(gate.gaps.join('\n')).toMatch(/地面|分组/)
  })

  it('keeps a vector parse open until the drawing is viewed and pending openings are closed', () => {
    rmSync(join(root, '.toolman/su/interpretation_corrections.json'), { force: true })
    rmSync(join(root, 'scripts/su_phases/interpretation_corrections.json'), { force: true })
    writeFileSync(join(root, 'scripts/su_phases/floorplan_parse_report.md'), '# 识别报告\n')
    writeFileSync(join(root, 'scripts/su_phases/floorplan_wall_overlay.png'), 'png')
    writeFileSync(
      join(root, 'scripts/su_phases/floorplan_parse.json'),
      JSON.stringify({ source_kind: 'vector', ambiguous_opening_count: 2 }),
    )
    writeFileSync(
      join(root, 'scripts/su_phases/source_interpretation.json'),
      JSON.stringify({
        modeling_allowed: true,
        walls: [{}, {}, {}, {}],
        rooms: [{ name: '客厅' }],
        openings: [{ type: 'window', needs_confirmation: true }],
        furniture: [],
      }),
    )
    writeFileSync(
      join(root, 'design_model.json'),
      JSON.stringify({
        walls: { w1: {} },
        spaces: { space_001: { name: '客厅' } },
        openings: { win_1: { type: 'window', needs_confirmation: true } },
        metadata: { geometry_qa: { passed: true } },
      }),
    )
    const history = [
      step('review_import_stages', '{"status":"complete"}'),
      step('validate_import_source_constraints', '{"status":"passed"}'),
    ]
    const open = evaluateCompletionGate(task(history, '解析这张平面图'))
    expect(open.ok).toBe(false)
    expect(open.gaps.join('\n')).toMatch(/toolman_view_image/)
    expect(open.gaps.join('\n')).toMatch(/洞口待确认/)
    expect(open.gaps.join('\n')).toMatch(/家具/)

    const stale = evaluateCompletionGate(
      task(
        [
          step('toolman_view_image', '{"status":"ok"}'),
          ...history,
          step('toolman_floorplan_parse_pipeline', '{"status":"passed"}'),
        ],
        '解析这张平面图',
        { floorplanVisionReviewed: true },
      ),
    )
    expect(stale.gaps.join('\n')).toMatch(/toolman_view_image/)
  })

  it('blocks the parse only on blocker self-check issues', () => {
    writeFileSync(join(root, 'scripts/su_phases/floorplan_parse_report.md'), '# 识别报告\n')
    writeFileSync(join(root, 'scripts/su_phases/floorplan_parse.json'), JSON.stringify({ source_kind: 'vector' }))
    writeFileSync(
      join(root, 'design_model.json'),
      JSON.stringify({ walls: { w1: {} }, openings: { d1: { type: 'door' } }, metadata: { geometry_qa: { passed: true } } }),
    )
    const history = [
      step('bash', 'floorplan_parse_report.md'),
      step('review_import_stages', '{"status":"complete"}'),
      step('validate_import_source_constraints', '{"status":"passed"}'),
    ]
    writeFileSync(
      join(root, 'scripts/su_phases/source_interpretation.json'),
      JSON.stringify({ quality_issues: [{ severity: 'warning', message: '墙_003 厚度 50mm' }] }),
    )
    const selfCheckGaps = () =>
      evaluateCompletionGate(task(history, '解析这张平面图')).gaps.filter((gap) => gap.includes('识别自检'))
    expect(selfCheckGaps()).toEqual([])
    writeFileSync(
      join(root, 'scripts/su_phases/source_interpretation.json'),
      JSON.stringify({ quality_issues: [{ severity: 'blocker', message: '只识别到 2 段墙' }] }),
    )
    expect(selfCheckGaps()).toEqual(['识别自检阻断：只识别到 2 段墙'])
  })

  it('accepts floor recipe partial when every expected floor was created', () => {
    writeFileSync(join(root, 'scripts/su_phases/model_capture.png'), 'png')
    const gate = evaluateCompletionGate(
      task(
        [
          step('execute_project_model', '{"status":"success"}'),
          step(
            'toolman_wall_contour_floors',
            '{"status":"partial","floors_created":8,"floors_expected":8,"warnings":["open room"]}',
          ),
          step('organize_project_entities', '{"status":"success"}'),
          step('verify_scene_against_design_model', '{"status":"passed"}'),
          step('capture_design', '{"status":"ok","output_path":"scripts/su_phases/model_capture.png"}'),
        ],
        '按解析结果建模',
        { floorplanModelVisionReviewed: true },
      ),
    )
    expect(gate.gaps.join('\n')).not.toContain('地面配方')
  })

  it('requires finishes to be applied when the design model records them', () => {
    writeFileSync(join(root, 'scripts/su_phases/model_capture.png'), 'png')
    writeFileSync(
      join(root, 'design_model.json'),
      JSON.stringify({
        walls: { w1: {} },
        finishes: { walls: { name: '白墙', material_id: 'wall_white', color: '#F7F7F5' } },
      }),
    )
    const missing = evaluateCompletionGate(
      task(
        [
          step('execute_project_model', '{"status":"success"}'),
          step('toolman_wall_contour_floors', '{"status":"passed","floors_created":1}'),
          step('organize_project_entities', '{"status":"success"}'),
          step('verify_scene_against_design_model', '{"status":"passed"}'),
          step('capture_design', '{"status":"ok","output_path":"scripts/su_phases/model_capture.png"}'),
        ],
        '按解析结果建模',
        { floorplanModelVisionReviewed: true },
      ),
    )
    expect(missing.gaps.join('\n')).toContain('toolman_apply_finishes')
  })

  it('requires the ceiling recipe when the design model has ceiling zones', () => {
    writeFileSync(join(root, 'scripts/su_phases/model_capture.png'), 'png')
    writeFileSync(
      join(root, 'design_model.json'),
      JSON.stringify({ walls: { w1: {} }, ceiling_zones: { ceiling_001: { bottom_mm: 2400 } } }),
    )
    const base = [
      step('execute_project_model', '{"status":"success"}'),
      step('toolman_wall_contour_floors', '{"status":"needs_confirmation","floors_created":2}'),
      step('organize_project_entities', '{"status":"success"}'),
      step('verify_scene_against_design_model', '{"status":"passed"}'),
      step('capture_design', '{"status":"ok","output_path":"scripts/su_phases/model_capture.png"}'),
    ]
    const missing = evaluateCompletionGate(task(base, '按解析结果建模', { floorplanModelVisionReviewed: true }))
    expect(missing.gaps.join('\n')).toContain('toolman_ceiling_zones')
    expect(missing.gaps.join('\n')).not.toContain('地面配方')
    const done = evaluateCompletionGate(
      task(
        [
          step('execute_project_model', '{"status":"success"}'),
          step('toolman_wall_contour_floors', '{"status":"needs_confirmation","floors_created":2}'),
          step('toolman_ceiling_zones', '{"status":"needs_confirmation","ceilings_created":1}'),
          step('organize_project_entities', '{"status":"success"}'),
          step('verify_scene_against_design_model', '{"status":"passed"}'),
          step('capture_design', '{"status":"ok","output_path":"scripts/su_phases/model_capture.png"}'),
        ],
        '按解析结果建模',
        { floorplanModelVisionReviewed: true },
      ),
    )
    expect(done.gaps.join('\n')).not.toContain('吊顶配方')
    expect(done.gaps.join('\n')).not.toContain('场景核对必须')
  })
})
