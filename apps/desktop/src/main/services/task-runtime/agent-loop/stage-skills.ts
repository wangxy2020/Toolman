import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import type { AgentTask } from '@toolman/shared'

import { resolveCadVendorRoot } from '../../cad-mcp-paths'
import { getSkillContent } from '../../skill.service'
import { resolveTaskToolWorkingDirectory } from '../task-workspace.service'

function stripPluginBanner(markdown: string): string {
  return markdown
    .split('\n')
    .filter((line) => !/plugin[- ]only|仅插件|仅供插件/i.test(line))
    .join('\n')
    .trim()
}

function readSkillFile(path: string): string | null {
  if (!existsSync(path)) return null
  try {
    return stripPluginBanner(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

function readHarnessSkill(skillId: string): string | null {
  const root = resolveCadVendorRoot('sketchup')
  if (!root) return null
  return readSkillFile(join(root, 'skills', skillId, 'SKILL.md'))
}

const HARNESS_SKILL_IDS = new Set([
  'bathroom-planning',
  'common-operations',
  'component-search',
  'design-rules',
  'designer-workflow',
  'geometry-composition',
  'import-floorplan',
  'natural-commands',
  'project-runtime-memory',
  'semantic-positioning',
  'sketchfab-search',
  'spatial-validation',
  'start-project',
  'styles',
])

function readDesktopSkill(): string | null {
  try {
    return getSkillContent('sketchup')?.trim() || null
  } catch {
    return null
  }
}

function skillDescription(body: string | null): string {
  const match = body ? /^description:\s*(.+)$/m.exec(body) : null
  return match?.[1]?.trim() ?? ''
}

function projectSkillFiles(task: Pick<AgentTask, 'id' | 'assistantId' | 'workspaceId' | 'workspaceRoot' | 'history'>): Map<string, string> {
  const files = new Map<string, string>()
  let root = ''
  try {
    root = resolveTaskToolWorkingDirectory(task)
  } catch {
    return files
  }
  if (!root) return files
  for (const dir of ['.agents/skills', '.claude/skills']) {
    const base = join(root, dir)
    if (!existsSync(base)) continue
    let entries: string[] = []
    try {
      entries = readdirSync(base)
    } catch {
      continue
    }
    for (const entry of entries.sort()) {
      if (files.has(entry) || HARNESS_SKILL_IDS.has(entry) || entry.startsWith('import-source-')) continue
      const path = join(base, entry, 'SKILL.md')
      if (existsSync(path)) files.set(entry, path)
    }
  }
  return files
}

/** Full text of one skill, for toolman_read_skill. */
export function readSkillById(task: AgentTask, id: string): string | null {
  const name = id.trim()
  if (name === 'sketchup') return readDesktopSkill()
  if (HARNESS_SKILL_IDS.has(name)) return readHarnessSkill(name)
  const path = projectSkillFiles(task).get(name)
  return path ? readSkillFile(path) : null
}

/** One line per skill; the model reads the ones it needs. */
function buildSkillIndex(task: AgentTask): string {
  const lines = [`- sketchup：${skillDescription(readDesktopSkill())}`]
  for (const id of HARNESS_SKILL_IDS) lines.push(`- ${id}：${skillDescription(readHarnessSkill(id))}`)
  for (const [id, path] of projectSkillFiles(task)) lines.push(`- ${id}（项目技能）：${skillDescription(readSkillFile(path))}`)
  return [
    '### 技能目录',
    '需要某个技能的做法时调用 toolman_read_skill 读全文。',
    ...lines,
  ].join('\n')
}

/**
 * Always send only the concise skill index; the model calls toolman_read_skill when it
 * actually needs a skill's full instructions, instead of re-sending ~24KB every round.
 */
export function buildSkillPrompt(task: AgentTask, _gaps: readonly string[] = []): string {
  return buildSkillIndex(task)
}
