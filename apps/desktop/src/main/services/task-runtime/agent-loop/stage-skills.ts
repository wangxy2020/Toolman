import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { isTaskToolStepRecord, parseTaskToolStepInput, type AgentTask } from '@toolman/shared'

import { resolveCadVendorRoot } from '../../cad-mcp-paths'
import { getSkillContent } from '../../skill.service'
import { resolveTaskToolWorkingDirectory } from '../task-workspace.service'
import { shortToolName } from './tool-guard'

/** The same references go out for every request; the model picks what applies. */
const HARNESS_REFERENCE_SKILLS = ['import-floorplan', 'common-operations', 'spatial-validation', 'geometry-composition']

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

/** A parse in this task with no execute after it: its review notes are still current. */
function parseReviewOpen(task: Pick<AgentTask, 'history'>): boolean {
  let parseAt = -1
  let executeAt = -1
  task.history.forEach((step, index) => {
    if (step.status !== 'completed' || !isTaskToolStepRecord(step)) return
    const name = shortToolName(parseTaskToolStepInput(step.input).toolName)
    if (name === 'toolman_floorplan_parse_pipeline' || name === 'import_floorplan_to_model') parseAt = index
    if (name === 'execute_project_model' || name === 'toolman_floorplan_model_pipeline') executeAt = index
  })
  return parseAt >= 0 && parseAt > executeAt
}

function readProjectDynamicSkills(
  task: Pick<AgentTask, 'id' | 'assistantId' | 'workspaceId' | 'workspaceRoot' | 'history'>,
): string[] {
  let root = ''
  try {
    root = resolveTaskToolWorkingDirectory(task)
  } catch {
    return []
  }
  if (!root) return []
  const reviewOpen = parseReviewOpen(task)
  const sections: string[] = []
  const seen = new Set<string>()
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
      if (seen.has(entry)) continue
      if (HARNESS_SKILL_IDS.has(entry)) continue
      // Per-import memories pile up on every re-parse; only the open review is current.
      if (entry.startsWith('import-source-') && !(reviewOpen && entry.startsWith('import-source-review-'))) continue
      const body = readSkillFile(join(base, entry, 'SKILL.md'))
      if (!body) continue
      seen.add(entry)
      sections.push(`### 项目技能：${entry}\n\n${body}`)
    }
  }
  return sections
}

function excerptSkill(skillId: string, limit = 1600): string | null {
  const body = readHarnessSkill(skillId)
  if (!body) return null
  return body.length <= limit ? body : `${body.slice(0, limit)}\n…（技能后文按需要再读）`
}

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
 * Open floorplan work: the skills that describe it go in full. Otherwise only the index,
 * so a small edit request is not buried under the floorplan manual.
 */
export function buildSkillPrompt(task: AgentTask, gaps: readonly string[] = []): string {
  if (gaps.length === 0) return buildSkillIndex(task)
  const sections: string[] = []
  const desktopSkill = readDesktopSkill()
  if (desktopSkill) sections.push(`### 技能：sketchup\n\n${desktopSkill}`)
  const skillIds = [...HARNESS_REFERENCE_SKILLS]
  if (/家具|组件|component/.test(gaps.join('\n'))) skillIds.push('component-search')
  for (const id of skillIds) {
    const body = excerptSkill(id)
    if (body) sections.push(`### 技能：${id}（sketchup-agent-harness）\n\n${body}`)
  }
  sections.push(...readProjectDynamicSkills(task))
  return sections.join('\n\n')
}
