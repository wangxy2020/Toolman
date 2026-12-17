import { describe, expect, it, vi } from 'vitest'

import type { AgentTask } from '@toolman/shared'

vi.mock('../task-workspace.service', () => ({
  resolveTaskToolWorkingDirectory: vi.fn(() => '/tmp/su-guard'),
}))

import { guardSketchUpToolCall } from './tool-guard'

function task(patch: Partial<AgentTask> = {}): AgentTask {
  return {
    id: '550e8400-e29b-41d4-a716-446655440010',
    workspaceId: '00000000-0000-0000-0000-000000000002',
    title: '解析图纸',
    goal: '解析 PLY_floor plan.dwg 图纸并提取可用于建模的结构化信息',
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
    ...patch,
  }
}

describe('guardSketchUpToolCall', () => {
  it('blocks modeling tools before the user confirms a parse', () => {
    const decision = guardSketchUpToolCall(
      task(),
      'mcp__sketchup-mcp-server__execute_project_model',
      JSON.stringify({ project_path: '.' }),
    )
    expect(decision.allowed).toBe(false)
    expect(decision.reason).toContain('用户确认识别报告之前')
  })

  it('allows modeling when the user already asked to model the drawing', () => {
    const decision = guardSketchUpToolCall(
      task({
        title: '按图纸建模',
        goal: '工作区中有一份PLY.dwg图纸，按图纸建模。',
      }),
      'mcp__sketchup-mcp-server__execute_project_model',
      JSON.stringify({ project_path: '.' }),
    )
    expect(decision.allowed).toBe(true)
  })

  it('forces clean_before_execute even when the model passes false', () => {
    const decision = guardSketchUpToolCall(
      task({
        title: '按图纸建模',
        goal: '工作区中有一份PLY.dwg图纸，按图纸建模。',
      }),
      'mcp__sketchup-mcp-server__execute_project_model',
      JSON.stringify({ project_path: '.', clean_before_execute: false, allow_partial: true }),
    )
    expect(decision.allowed).toBe(true)
    expect(JSON.parse(decision.argsJson)).toMatchObject({ clean_before_execute: true })
  })

  it('allows modeling after an explicit confirm goal', () => {
    const decision = guardSketchUpToolCall(
      task({
        title: '确认落模',
        goal: '按解析结果建模',
        metadata: { floorplanConfirmed: true },
      }),
      'mcp__sketchup-mcp-server__execute_project_model',
      JSON.stringify({ project_path: '' }),
    )
    expect(decision.allowed).toBe(true)
    expect(JSON.parse(decision.argsJson).project_path).toBe('.')
  })

  it('fills a missing import_id on an import repair', () => {
    const decision = guardSketchUpToolCall(
      task(),
      'mcp__sketchup-mcp-server__repair_imported_boundary_coverage',
      JSON.stringify({ project_path: '.' }),
      { latestImportId: 'import_001' },
    )
    expect(decision.allowed).toBe(true)
    expect(JSON.parse(decision.argsJson).import_id).toBe('import_001')
  })

  it('fills a missing correction stage', () => {
    const decision = guardSketchUpToolCall(
      task(),
      'mcp__sketchup-mcp-server__record_import_correction',
      JSON.stringify({ project_path: '.', import_id: 'import_001', correction_type: 'accept', summary: '墙路径待后续修复' }),
    )
    expect(JSON.parse(decision.argsJson).stage).toBe('source_fidelity')
  })

  it('fills a missing import_id without changing the chosen tool', () => {
    const decision = guardSketchUpToolCall(
      task({ goal: '按解析结果建模', title: '确认落模' }),
      'mcp__sketchup-mcp-server__review_import_stages',
      JSON.stringify({ project_path: '.' }),
      { latestImportId: 'import_003' },
    )
    expect(decision.allowed).toBe(true)
    expect(JSON.parse(decision.argsJson).import_id).toBe('import_003')
  })

  it('lets the model repair the scene before the user confirms modeling', () => {
    const decision = guardSketchUpToolCall(
      task(),
      'mcp__sketchup-mcp-server__create_door',
      JSON.stringify({ wall_id: '墙_023', width: 900 }),
    )
    expect(decision.allowed).toBe(true)
  })

  it('does not treat a pasted parse summary as modeling confirmation', () => {
    const decision = guardSketchUpToolCall(
      task({
        title: '解析图纸',
        goal: '解析 PLY_floor plan.dwg 图纸并提取可用于建模的结构化信息\n\n【前序分析摘要】\n确认前不落模。',
      }),
      'mcp__sketchup-mcp-server__execute_project_model',
      JSON.stringify({ project_path: '.' }),
    )
    expect(decision.allowed).toBe(false)
  })

  it('lets the model repair an import before the user confirms modeling', () => {
    const decision = guardSketchUpToolCall(
      task(),
      'mcp__sketchup-mcp-server__repair_imported_shell_overreach',
      JSON.stringify({ project_path: '.', import_id: 'import_001' }),
    )
    expect(decision.allowed).toBe(true)
  })

  it('blocks import tools on a branch-only edit', () => {
    const decision = guardSketchUpToolCall(
      task({
        title: '左移 100mm',
        goal: '把选中的柜子左移 100mm',
        metadata: { branchOnlyEdit: true },
      }),
      'mcp__sketchup-mcp-server__import_floorplan_to_model',
      JSON.stringify({ project_path: '.' }),
    )
    expect(decision.allowed).toBe(false)
    expect(decision.reason).toContain('分支编辑')
  })
})
