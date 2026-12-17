import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import type { AgentTask } from '@toolman/shared'
import {
  looksLikeSketchUpIncrementalEdit,
  looksLikeSketchUpOrganizeOnly,
  looksLikeSketchUpPrimitiveCreate,
} from '@toolman/shared'

import { resolveCadVendorRoot } from '../../cad-mcp-paths'
import { getSkillContent } from '../../skill.service'
import {
  looksLikeExplicitModelConfirm,
  looksLikeSketchUpCadGoal,
  looksLikeSketchUpContinueExecuteGoal,
  looksLikeSketchUpFloorplanModelGoal,
  looksLikeSketchUpFloorplanParseGoal,
  looksLikeSketchUpFloorplanParseOnlyGoal,
  sketchUpUserIntentText,
} from '../planner/plan-repair-goals'
import { resolveTaskToolWorkingDirectory } from '../task-workspace.service'
import { looksLikeSketchUpBriefModelGoal } from './brief-model'

export type SketchUpTaskStage = 'parse' | 'model' | 'edit'

const MODEL_STAGE_HARNESS_SKILLS = [
  'common-operations',
  'spatial-validation',
  'geometry-composition',
  'project-runtime-memory',
]

/** SKILL fast-path primitives / empty room shells — stay on the narrow edit toolset. */
function looksLikeSketchUpSimplePrimitiveGoal(goal: string): boolean {
  if (/平面图|户型|图纸|dwg|dxf|\.pdf|手绘|扫描/i.test(goal)) return false
  if (looksLikeSketchUpPrimitiveCreate(goal)) return true
  return /立方体|正方体|长方体|create_box|楼梯|create_stairs|矩形房间|空壳|create_rectangular_room|build_and_execute_rectangular_space/i.test(
    goal,
  )
}

export function resolveSketchUpTaskStage(task: Pick<AgentTask, 'goal' | 'title' | 'metadata'>): SketchUpTaskStage {
  const goal = sketchUpUserIntentText(`${task.title ?? ''}\n${task.goal ?? ''}`)
  if (task.metadata?.branchOnlyEdit === true) return 'edit'
  // A spoken room program has no drawing to parse. Model from the brief instead.
  if (looksLikeSketchUpBriefModelGoal(goal)) return 'model'
  if (looksLikeSketchUpFloorplanParseOnlyGoal(sketchUpUserIntentText(task.goal?.trim() || task.title || ''))) return 'parse'
  if (
    looksLikeSketchUpFloorplanModelGoal(goal) ||
    looksLikeExplicitModelConfirm(goal) ||
    looksLikeSketchUpContinueExecuteGoal(goal)
  ) {
    return 'model'
  }
  if (
    looksLikeSketchUpFloorplanParseGoal(goal) ||
    looksLikeSketchUpCadGoal(goal) ||
    /落模|execute_project_model|按图建模|在 ?(?:SU|SketchUp) ?中建模/i.test(goal) ||
    (/平面图|户型|图纸|dwg|dxf/i.test(goal) && /建模|落模|识别|解析/.test(goal))
  ) {
    return task.metadata?.floorplanConfirmed === true ? 'model' : 'parse'
  }
  // Tiny transforms / organize / SKILL primitives → edit (restricted MCP set).
  if (
    looksLikeSketchUpIncrementalEdit(goal) ||
    looksLikeSketchUpOrganizeOnly(goal) ||
    looksLikeSketchUpSimplePrimitiveGoal(goal)
  ) {
    return 'edit'
  }
  // Ambiguous SketchUp work defaults to model (bash + recipes), not the narrow edit set.
  return 'model'
}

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

function readProjectDynamicSkills(
  task: Pick<AgentTask, 'id' | 'assistantId' | 'workspaceId' | 'workspaceRoot'>,
  stage: SketchUpTaskStage,
): string[] {
  let root = ''
  try {
    root = resolveTaskToolWorkingDirectory(task)
  } catch {
    return []
  }
  if (!root) return []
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
      if (stage !== 'parse' && entry.startsWith('import-source-review-')) continue
      // Modeling works from design_model; per-import memories pile up on every re-parse.
      if (stage === 'model' && entry.startsWith('import-source-')) continue
      const body = readSkillFile(join(base, entry, 'SKILL.md'))
      if (!body) continue
      seen.add(entry)
      sections.push(`### 项目技能：${entry}\n\n${body}`)
    }
  }
  return sections
}

export const TOOLMAN_SKETCHUP_OVERRIDES = [
  '## Toolman 规则（与其他技能冲突时以此为准）',
  '- 用户只要求解析时，先写入 design_model 与 QA 预览，确认之前禁止 execute_project_model、build_and_execute_rectangular_space、create_rectangular_room。用户已经要求按图建模时，同一长任务在识别之后继续完整落模。',
  '- 按图建模主路径：toolman_floorplan_model_pipeline（execute 清场落模 → 地面 → 吊顶/家具 → 分组 → 材质 → 核对 → 截图）。用户要求水电、开关插座、全屋或精装时才放置开关插座与管线；用户要求机位图或游览视频时才做这两步。只要求墙、地、门窗时不要补做这些。确认后继续做完当次要求，不停在白模截图。用户当次明确尺寸优先于图纸，差异写入 design_model。失败时用 bash / toolman_correct_interpretation 修 design_model 或删错实体，然后必须再次调用落模流水线；禁止用零散 create_wall 往脏场景叠墙。',
  '- 图片、扫描件、手绘平面图必须调用 toolman_view_image 看图，OCR 盘点只作辅助。看图后用 toolman_correct_interpretation 补全，再重新解析并导入。',
  '- 当前模型不能看图时，几何核对通过后把未做视觉核对列为待确认，不要卡在看图门槛。',
  '- DWG/DXF 的矢量脚本只做量测初稿。图片脚本只做盘点和 OCR。几何确认以看图、修正和最新 QA 预览为准。',
  '- 工作区面向用户保留 design_model.json 索引、有内容的专业文件、落模截图和少量 QA 预览；不要在项目根目录堆调试脚本、重复报告或临时渲染图（可写在 .toolman/work，完成后会被清理）。',
  '- 缺口未关闭时继续修复。认为任务完成时调用 toolman_finish_task；summary 只用简体中文说明结果和待确认项，不要罗列内部文件路径。',
  '- 落模截图会随 capture_design 回到当前对话。仍要用 toolman_view_image 对照图纸核对，发现偏差就继续改。',
].join('\n')

function excerptSkill(skillId: string, limit = 1800): string | null {
  const body = readHarnessSkill(skillId)
  if (!body) return null
  return body.length <= limit ? body : `${body.slice(0, limit)}\n…（技能后文按当前缺口再读）`
}

function gapSkillIds(stage: SketchUpTaskStage, gaps: readonly string[]): string[] {
  const text = gaps.join('\n')
  if (stage === 'parse') {
    const ids = ['import-floorplan']
    if (/房间|墙|门窗|洞口|家具|叠加|预览/.test(text) || gaps.length === 0) ids.push('spatial-validation')
    return ids
  }
  if (stage === 'model') {
    const ids = ['common-operations', 'spatial-validation', 'geometry-composition']
    if (/家具|组件|component/.test(text)) ids.push('component-search')
    return ids
  }
  if (stage === 'edit') return ['common-operations']
  return [...MODEL_STAGE_HARNESS_SKILLS]
}

export function buildStageSkillPrompt(
  task: AgentTask,
  gaps: readonly string[] = [],
): { stage: SketchUpTaskStage; prompt: string } {
  const stage = resolveSketchUpTaskStage(task)
  const sections: string[] = []
  const skillIds = gapSkillIds(stage, gaps)

  if (stage === 'model' || stage === 'parse' || stage === 'edit') {
    if (stage === 'parse' || stage === 'model') {
      const desktopSkill = (() => {
        try {
          return getSkillContent('sketchup')
        } catch {
          return null
        }
      })()
      if (desktopSkill?.trim()) sections.push(`### 技能：sketchup\n\n${desktopSkill.trim()}`)
    }
    for (const id of skillIds) {
      const body = excerptSkill(id, stage === 'parse' ? 1600 : 1800)
      if (body) sections.push(`### 技能：${id}（sketchup-agent-harness）\n\n${body}`)
    }
    sections.push(...readProjectDynamicSkills(task, stage))
    if (stage === 'parse') {
      sections.push(
        '下一步由你决定。可以先看工作区图纸和已有脚本，也可以调用量测流水线。对照叠加图和 QA 预览。缺口由你选择脚本或工具处理。定位实体时再查询。',
      )
    }
    if (stage === 'edit') {
      sections.push('当前阶段只做局部修改。可用工具以本阶段工具表为准。需要定位时先 query_entities 或 resolve_entities。')
    }
    sections.push(TOOLMAN_SKETCHUP_OVERRIDES)
    return { stage, prompt: sections.join('\n\n') }
  }

  const desktopSkill = (() => {
    try {
      return getSkillContent('sketchup')
    } catch {
      return null
    }
  })()
  if (desktopSkill?.trim()) sections.push(`### 技能：sketchup\n\n${desktopSkill.trim()}`)

  for (const id of MODEL_STAGE_HARNESS_SKILLS) {
    const body = readHarnessSkill(id)
    if (body) sections.push(`### 技能：${id}（sketchup-agent-harness）\n\n${body}`)
  }

  sections.push(...readProjectDynamicSkills(task, stage))
  sections.push(TOOLMAN_SKETCHUP_OVERRIDES)

  return { stage, prompt: sections.join('\n\n') }
}
