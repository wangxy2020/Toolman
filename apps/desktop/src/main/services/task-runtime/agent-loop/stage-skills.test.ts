import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

import type { AgentTask } from '@toolman/shared'

const root = mkdtempSync(join(tmpdir(), 'tm-stage-skills-'))
mkdirSync(join(root, '.agents', 'skills', 'project-notes'), { recursive: true })
writeFileSync(join(root, '.agents', 'skills', 'project-notes', 'SKILL.md'), '# 项目技能\n核对门洞后再落模。\n')

vi.mock('../task-workspace.service', () => ({
  resolveTaskToolWorkingDirectory: vi.fn(() => root),
}))

vi.mock('../../skill.service', () => ({
  getSkillContent: vi.fn(() => '# sketchup\n桌面技能'),
}))

const sketchupVendorRoot = vi.hoisted(() => {
  const path = require('node:path') as typeof import('node:path')
  return path.resolve(__dirname, '../../../../../../../vendor/cad/sketchup')
})

vi.mock('../../cad-mcp-paths', () => ({
  resolveCadVendorRoot: vi.fn(() => sketchupVendorRoot),
}))

import { buildStageSkillPrompt, resolveSketchUpTaskStage } from './stage-skills'

function task(goal: string, metadata: Record<string, unknown> = {}): AgentTask {
  return {
    id: '550e8400-e29b-41d4-a716-446655440011',
    workspaceId: '00000000-0000-0000-0000-000000000002',
    title: goal,
    goal,
    status: 'pending',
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
    metadata,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }
}

describe('stage skills', () => {
  it('classifies parse, model and edit stages', () => {
    expect(resolveSketchUpTaskStage(task('解析这张平面图并写识别报告'))).toBe('parse')
    expect(resolveSketchUpTaskStage(task('按平面图建模'))).toBe('model')
    expect(resolveSketchUpTaskStage(task('按平面图在SU中建模'))).toBe('model')
    expect(resolveSketchUpTaskStage(task('工作区中有一份PLY.dwg图纸，里面有3张平面图，户型图是一张，家具布置方案按右下家布置，按图纸建模。'))).toBe('model')
    expect(resolveSketchUpTaskStage(task('按解析结果建模'))).toBe('model')
    expect(
      resolveSketchUpTaskStage(
        task('解析这张平面图并写识别报告\n\n【前序分析摘要】\n确认前不落模。次卧和玄关之间有墙。'),
      ),
    ).toBe('parse')
    expect(resolveSketchUpTaskStage(task('左移柜子', { branchOnlyEdit: true }))).toBe('edit')
    expect(resolveSketchUpTaskStage(task('沙发左移 20cm'))).toBe('edit')
    expect(resolveSketchUpTaskStage(task('创建一个边长1000mm的立方体'))).toBe('edit')
    expect(resolveSketchUpTaskStage(task('没有图纸，客厅4.2×3.6，净高2.8米，帮我建模'))).toBe('model')
    // Ambiguous SketchUp asks must not fall into the narrow edit toolset.
    expect(resolveSketchUpTaskStage(task('在 SketchUp 里把这个空间整理完善一下'))).toBe('model')
    expect(resolveSketchUpTaskStage(task('帮我在 SU 里继续完善模型'))).toBe('model')
  })

  it('loads parse skills for the current drawing gaps', () => {
    const { stage, prompt } = buildStageSkillPrompt(task('解析 PLY_floor plan.dwg 图纸'), ['还有 2 个洞口待确认'])
    expect(stage).toBe('parse')
    expect(prompt).toContain('桌面技能')
    expect(prompt).toContain('import-floorplan')
    expect(prompt).toContain('下一步由你决定')
    expect(prompt).toContain('用户只要求解析时')
    expect(prompt).toContain('项目技能')
    expect(prompt).not.toContain('Plugin-only')
  })

  it('loads the edit skill for local changes', () => {
    const { stage, prompt } = buildStageSkillPrompt(task('沙发左移 20cm', { branchOnlyEdit: true }))
    expect(stage).toBe('edit')
    expect(prompt).toContain('局部修改')
    expect(prompt).toContain('common-operations')
    expect(prompt).not.toContain('桌面技能')
  })

  it('loads modeling skills after confirmation', () => {
    const { prompt } = buildStageSkillPrompt(task('按解析结果建模'), ['还没有放置家具'])
    expect(prompt).toContain('common-operations')
    expect(prompt).toContain('spatial-validation')
    expect(prompt).toContain('geometry-composition')
    expect(prompt).toContain('component-search')
  })
})
