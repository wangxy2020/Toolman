import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

import type { AgentTask } from '@toolman/shared'

const root = mkdtempSync(join(tmpdir(), 'tm-stage-skills-'))
mkdirSync(join(root, '.agents', 'skills', 'project-notes'), { recursive: true })
writeFileSync(join(root, '.agents', 'skills', 'project-notes', 'SKILL.md'), '---\nname: project-notes\ndescription: 本项目的门洞做法\n---\n# 项目技能\n核对门洞后再落模。\n')

vi.mock('../task-workspace.service', () => ({
  resolveTaskToolWorkingDirectory: vi.fn(() => root),
}))

vi.mock('../../skill.service', () => ({
  getSkillContent: vi.fn(() => '---\nname: sketchup\ndescription: 桌面技能说明\n---\n# sketchup\n桌面技能正文'),
}))

const sketchupVendorRoot = vi.hoisted(() => {
  const path = require('node:path') as typeof import('node:path')
  return path.resolve(__dirname, '../../../../../../../vendor/cad/sketchup')
})

vi.mock('../../cad-mcp-paths', () => ({
  resolveCadVendorRoot: vi.fn(() => sketchupVendorRoot),
}))

import { buildSkillPrompt, readSkillById } from './stage-skills'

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

describe('skill prompt', () => {
  it('loads the same skills whatever the user wrote', () => {
    const parse = buildSkillPrompt(task('解析这张平面图并写识别报告'), [])
    const edit = buildSkillPrompt(task('沙发左移 20cm'), [])
    expect(parse).toBe(edit)
    expect(parse).toContain('- sketchup：桌面技能说明')
    expect(parse).toContain('- common-operations：')
    expect(parse).toContain('- project-notes（项目技能）：本项目的门洞做法')
    expect(parse).not.toContain('桌面技能正文')
  })

  it('keeps the prompt to the skill index even while floorplan work is open', () => {
    const prompt = buildSkillPrompt(task('按解析结果建模'), ['还没有落模'])
    expect(prompt).toContain('- sketchup：桌面技能说明')
    expect(prompt).not.toContain('桌面技能正文')
  })

  it('reads any listed skill in full', () => {
    const t = task('改材质')
    expect(readSkillById(t, 'sketchup')).toContain('桌面技能正文')
    expect(readSkillById(t, 'project-notes')).toContain('核对门洞后再落模')
    expect(readSkillById(t, 'common-operations')).toContain('common-operations')
    expect(readSkillById(t, 'nope')).toBeNull()
  })

  it('adds component search when the open items mention furniture', () => {
    expect(buildSkillPrompt(task('按解析结果建模'), ['还没有放置家具'])).toContain('component-search')
  })
})
