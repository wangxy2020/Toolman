import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import type { AgentTask, TaskPlan, TaskStepRecord } from '@toolman/shared'
import { buildSketchUpLongTaskGoal, parseToolArgsJsonLenient } from '@toolman/shared'

import {
  looksLikeSketchUpContinueExecuteGoal,
  looksLikeSketchUpGoal,
} from '../planner/plan-repair-goals.js'
import { repairSketchUpCadPlan } from '../planner/plan-repair-sketchup.js'
import {
  dedupeSketchUpHistory,
  demoteIneffectiveSketchUpCompletedSteps,
  normalizeSketchUpStepKey,
  wasSketchUpCadPipelineStepEffective,
} from '../sketchup-history-merge'
import { looksLikeMcpSoftToolFailure } from '../soft-tool-failure'
import { resolveTaskToolWorkingDirectory } from '../task-workspace.service'
import type { DomainOutcome, LongTaskDomainAdapter } from './types'

function stepOutputText(step: TaskStepRecord): string {
  if (step.output && typeof step.output === 'object' && step.output !== null) {
    const text = (step.output as { text?: unknown }).text
    if (typeof text === 'string' && text.trim()) return text.trim()
  }
  return step.error?.trim() || ''
}

function formatSketchUpDigest(task: AgentTask): string {
  const lines = dedupeSketchUpHistory(task.history)
    .filter((step) => step.kind === 'tool')
    .map((step) => {
      const softFail =
        step.status === 'completed' && !wasSketchUpCadPipelineStepEffective(step)
      const mark =
        softFail || step.status === 'failed'
          ? '✗'
          : step.status === 'completed'
            ? '✓'
            : step.status === 'skipped'
              ? '○'
              : step.status === 'running'
                ? '…'
                : '·'
      return `${mark} ${step.title}`
    })
  if (lines.length === 0) return ''
  return ['## 步骤进度', ...lines].join('\n')
}

function statusLabelZh(status: unknown): string {
  if (typeof status !== 'string') return '未知'
  const key = status.toLowerCase()
  if (key === 'success') return '成功'
  if (key === 'partial') return '部分完成'
  if (key === 'failed' || key === 'error') return '失败'
  if (key === 'geometry_qa_failed') return '几何验收未通过'
  if (key === 'cleanup_failed') return '清理失败'
  if (key === 'not_executed') return '未执行'
  if (key === 'post_execution_audit_failed') return '落模后审计失败'
  if (key === 'skipped') return '已跳过'
  if (key === 'dry_run') return '仅预览'
  return status
}

/** Digest for execute_project_model JSON — only call「建模成功」when status==success and QA passed. */
function formatExecuteProjectDigestText(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed.startsWith('{')) return '落模步骤已执行。'
  try {
    const parsed = JSON.parse(trimmed) as {
      status?: unknown
      reason?: unknown
      execution_qa?: {
        created?: unknown
        updated?: unknown
        skipped_dup?: unknown
        failed?: unknown
        A_dup?: unknown
        B_bad_overlap?: unknown
        C_junction?: unknown
        geometry_qa_status?: unknown
        normalized_count?: unknown
        raw_count?: unknown
      }
      geometry_qa?: { passed?: unknown; status?: unknown }
      generation_id?: unknown
    }
    const status = typeof parsed.status === 'string' ? parsed.status : 'unknown'
    const qa = parsed.execution_qa
    const geometryPassed =
      parsed.geometry_qa?.passed === true ||
      parsed.geometry_qa?.status === 'passed' ||
      qa?.geometry_qa_status === 'passed' ||
      (qa == null && status === 'success')
    const lines: string[] = [`状态：${statusLabelZh(status)}`]
    if (typeof parsed.reason === 'string' && parsed.reason.trim()) {
      lines.push(`原因：${parsed.reason.trim()}`)
    }
    if (typeof parsed.generation_id === 'string' && parsed.generation_id.trim()) {
      lines.push(`generation：${parsed.generation_id.trim()}`)
    }
    if (qa) {
      lines.push(
        `墙体：raw=${qa.raw_count ?? '—'} normalized=${qa.normalized_count ?? '—'} ` +
          `created=${qa.created ?? 0} updated=${qa.updated ?? 0} skipped=${qa.skipped_dup ?? 0} failed=${qa.failed ?? 0}`,
      )
      lines.push(
        `几何分级：A重复=${qa.A_dup ?? 0} B异常重叠=${qa.B_bad_overlap ?? 0} C合理交接=${qa.C_junction ?? 0}`,
      )
    }
    if (status === 'success' && geometryPassed) {
      lines.push('建模成功（几何验收通过）。')
    } else {
      lines.push('未报告建模成功：执行状态或几何验收未通过。')
    }
    return lines.join('\n')
  } catch {
    return '落模步骤已执行。'
  }
}

function formatSceneDigestText(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed.startsWith('{')) return '已读取场景信息。'
  try {
    const parsed = JSON.parse(trimmed) as {
      scene_info?: {
        entity_counts?: Record<string, unknown>
        layers?: unknown
      }
      entity_counts?: Record<string, unknown>
      layers?: unknown
      result?: { scene_info?: { entity_counts?: Record<string, unknown>; layers?: unknown } }
    }
    const info =
      parsed.scene_info ||
      parsed.result?.scene_info ||
      (parsed.entity_counts ? parsed : null)
    const counts =
      (info && 'entity_counts' in info ? info.entity_counts : null) ||
      parsed.entity_counts ||
      {}
    const layersRaw =
      (info && 'layers' in info ? info.layers : null) || parsed.layers || []
    const layers = Array.isArray(layersRaw)
      ? layersRaw.map((item) => String(item)).filter(Boolean)
      : []
    const faces = Number(counts.faces ?? 0) || 0
    const edges = Number(counts.edges ?? 0) || 0
    const groups = Number(counts.groups ?? 0) || 0
    const components = Number(counts.components ?? 0) || 0
    return [
      '场景摘要：',
      `面 ${faces} · 边 ${edges} · 群组 ${groups} · 组件 ${components}`,
      layers.length ? `图层：${layers.slice(0, 12).join('、')}${layers.length > 12 ? '…' : ''}` : '图层：（无）',
    ].join('\n')
  } catch {
    return '已读取场景信息。'
  }
}

function formatOrganizeDigestText(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed.startsWith('{')) return '分组步骤已执行。'
  try {
    const parsed = JSON.parse(trimmed) as {
      status?: unknown
      error?: unknown
      warning?: unknown
      note?: unknown
      leaf_count?: unknown
      tree?: unknown
      organization?: {
        leaf_count?: unknown
        tree?: unknown
        quality?: { ok?: unknown; other_ratio?: unknown }
      }
      quality?: { ok?: unknown; other_ratio?: unknown }
    }
    const org = parsed.organization && typeof parsed.organization === 'object' ? parsed.organization : {}
    const tree =
      (org.tree && typeof org.tree === 'object' ? org.tree : null) ||
      (parsed.tree && typeof parsed.tree === 'object' ? parsed.tree : null) ||
      {}
    const topKeys = Object.keys(tree as Record<string, unknown>)
    const leafCount =
      (typeof org.leaf_count === 'number' ? org.leaf_count : null) ??
      (typeof parsed.leaf_count === 'number' ? parsed.leaf_count : null) ??
      0
    const qualityOk =
      typeof org.quality?.ok === 'boolean'
        ? org.quality.ok
        : typeof parsed.quality?.ok === 'boolean'
          ? parsed.quality.ok
          : undefined
    const lines = [
      `状态：${statusLabelZh(parsed.status)}`,
      `叶子实体：${leafCount}`,
      `Outliner 顶层：${topKeys.length ? topKeys.join('、') : '（无）'}`,
      '说明：仅创建分组文件夹，不改写叶子组件原名。',
    ]
    if (qualityOk === false) {
      lines.push('分类偏弱（多数落入「其他」或未读到原名）：请打开 Outliner 核对，勿当作完整专业分类清单。')
    }
    if (typeof parsed.warning === 'string' && parsed.warning.trim()) {
      lines.push(parsed.warning.trim())
    }
    if (typeof parsed.error === 'string' && parsed.error.trim()) {
      lines.push(`错误：${parsed.error.trim()}`)
    }
    if (typeof parsed.note === 'string' && parsed.note.trim()) {
      lines.push(parsed.note.trim())
    }
    return lines.join('\n')
  } catch {
    return '分组步骤已执行。'
  }
}

function formatMm(value: unknown): string {
  const n = Number(value)
  if (!Number.isFinite(n)) return '?'
  if (Math.abs(n) >= 1000 && Math.abs(n) % 1000 < 0.5) return `${Math.round(n / 1000)}m`
  if (Math.abs(n) >= 1000) return `${(n / 1000).toFixed(1)}m`
  return `${Math.round(n)}mm`
}

function pathLengthMm(path: unknown): number | null {
  if (!Array.isArray(path) || path.length < 2) return null
  const a = path[0]
  const b = path[path.length - 1]
  if (!Array.isArray(a) || !Array.isArray(b)) return null
  const dx = Number(b[0]) - Number(a[0])
  const dy = Number(b[1]) - Number(a[1])
  if (![dx, dy].every(Number.isFinite)) return null
  return Math.hypot(dx, dy)
}

type DesignModelLike = {
  project_name?: unknown
  metadata?: {
    units?: unknown
    ceiling_height?: unknown
    execution_sync?: { status?: unknown; reason?: unknown; details?: { import_id?: unknown } }
  }
  spaces?: Record<string, { type?: unknown; bounds?: { min?: unknown[]; max?: unknown[] } }>
  walls?: Record<
    string,
    { height?: unknown; thickness?: unknown; path?: unknown; layer?: unknown }
  >
  openings?: Record<string, { type?: unknown; width?: unknown; height?: unknown }>
  quality_flags?: Array<{ code?: unknown; severity?: unknown; message?: unknown }>
}

function readDesignModelFromWorkspace(task: AgentTask): DesignModelLike | null {
  const candidates = new Set<string>()
  try {
    const resolved = resolveTaskToolWorkingDirectory(task)
    if (resolved?.trim()) candidates.add(resolved.trim())
  } catch {
    // ignore — fall back to workspaceRoot
  }
  if (task.workspaceRoot?.trim()) candidates.add(task.workspaceRoot.trim())

  for (const root of candidates) {
    const path = join(root, 'design_model.json')
    if (!existsSync(path)) continue
    try {
      return JSON.parse(readFileSync(path, 'utf8')) as DesignModelLike
    } catch {
      continue
    }
  }
  return null
}

function parseDesignModelFromStepText(raw: string): DesignModelLike | null {
  const trimmed = raw.trim()
  if (!trimmed.startsWith('{')) return null
  try {
    const parsed = JSON.parse(trimmed) as {
      design_model?: DesignModelLike
      status?: unknown
      import_id?: unknown
      mode?: unknown
      spaces?: DesignModelLike['spaces']
      walls?: DesignModelLike['walls']
    }
    if (parsed.design_model && typeof parsed.design_model === 'object') {
      return parsed.design_model
    }
    if (parsed.spaces || parsed.walls) {
      return parsed as DesignModelLike
    }
    return null
  } catch {
    return null
  }
}

function formatImportMetaFromText(raw: string): string[] {
  const trimmed = raw.trim()
  if (!trimmed.startsWith('{')) return []
  try {
    const parsed = JSON.parse(trimmed.split('\n…')[0] || trimmed) as {
      import_id?: unknown
      status?: unknown
      mode?: unknown
      requested_mode?: unknown
      quality_flags?: { execution_mode?: unknown; note?: unknown }
    }
    const lines: string[] = []
    if (typeof parsed.import_id === 'string' && parsed.import_id.trim()) {
      lines.push(`导入 ID：${parsed.import_id.trim()}`)
    }
    if (parsed.status != null) lines.push(`导入状态：${statusLabelZh(parsed.status)}`)
    if (typeof parsed.mode === 'string' && parsed.mode.trim()) {
      const mode = parsed.mode.trim()
      const requested =
        typeof parsed.requested_mode === 'string' && parsed.requested_mode.trim()
          ? parsed.requested_mode.trim()
          : ''
      lines.push(
        requested && requested !== mode ? `提取模式：${mode}（请求 ${requested}）` : `提取模式：${mode}`,
      )
    }
    return lines
  } catch {
    // Truncated JSON — pull fields with regex.
    const lines: string[] = []
    const importId = trimmed.match(/"import_id"\s*:\s*"([^"]+)"/)?.[1]
    const status = trimmed.match(/"status"\s*:\s*"([^"]+)"/)?.[1]
    const mode = trimmed.match(/"mode"\s*:\s*"([^"]+)"/)?.[1]
    if (importId) lines.push(`导入 ID：${importId}`)
    if (status) lines.push(`导入状态：${statusLabelZh(status)}`)
    if (mode) lines.push(`提取模式：${mode}`)
    return lines
  }
}

function formatDesignModelConfirmDigest(
  model: DesignModelLike,
  importMetaLines: string[] = [],
): string {
  const spaces = model.spaces && typeof model.spaces === 'object' ? model.spaces : {}
  const walls = model.walls && typeof model.walls === 'object' ? model.walls : {}
  const openings = model.openings && typeof model.openings === 'object' ? model.openings : {}
  const sync = model.metadata?.execution_sync
  const dirty =
    sync?.status === 'dirty' ||
    sync?.reason === 'floorplan_imported' ||
    /import/i.test(String(sync?.reason ?? ''))

  const lines: string[] = ['### 提取结果（请确认）']
  if (typeof model.project_name === 'string' && model.project_name.trim()) {
    lines.push(`项目：${model.project_name.trim()}`)
  }
  for (const meta of importMetaLines) lines.push(meta)
  if (sync?.status != null) {
    lines.push(
      `落模同步：${String(sync.status)}${sync.reason ? `（${String(sync.reason)}）` : ''}`,
    )
  }
  if (model.metadata?.ceiling_height != null) {
    lines.push(`默认净高：${formatMm(model.metadata.ceiling_height)}`)
  }

  const spaceEntries = Object.entries(spaces)
  lines.push(`空间：${spaceEntries.length}`)
  for (const [id, space] of spaceEntries.slice(0, 8)) {
    const min = space?.bounds?.min
    const max = space?.bounds?.max
    const w =
      Array.isArray(min) && Array.isArray(max) ? Number(max[0]) - Number(min[0]) : NaN
    const d =
      Array.isArray(min) && Array.isArray(max) ? Number(max[1]) - Number(min[1]) : NaN
    const h =
      Array.isArray(min) && Array.isArray(max) ? Number(max[2]) - Number(min[2]) : NaN
    const dims =
      [w, d, h].every(Number.isFinite) ? `${formatMm(w)} × ${formatMm(d)} × ${formatMm(h)}` : '尺寸未知'
    const type = typeof space?.type === 'string' && space.type.trim() ? space.type.trim() : 'space'
    lines.push(`- ${id}（${type}）：${dims}`)
  }
  if (spaceEntries.length > 8) lines.push(`- …另有 ${spaceEntries.length - 8} 个空间`)

  const wallEntries = Object.entries(walls)
  lines.push(`墙体：${wallEntries.length}`)
  for (const [id, wall] of wallEntries.slice(0, 12)) {
    const len = pathLengthMm(wall?.path)
    const bits = [
      len != null ? `长 ${formatMm(len)}` : null,
      wall?.height != null ? `高 ${formatMm(wall.height)}` : null,
      wall?.thickness != null ? `厚 ${formatMm(wall.thickness)}` : null,
    ].filter(Boolean)
    lines.push(`- ${id}${bits.length ? `：${bits.join(' · ')}` : ''}`)
  }
  if (wallEntries.length > 12) lines.push(`- …另有 ${wallEntries.length - 12} 面墙`)

  const openingEntries = Object.entries(openings)
  lines.push(`门窗洞口：${openingEntries.length}`)
  for (const [id, opening] of openingEntries.slice(0, 12)) {
    const type =
      typeof opening?.type === 'string' && opening.type.trim() ? opening.type.trim() : 'opening'
    const bits = [
      opening?.width != null ? `宽 ${formatMm(opening.width)}` : null,
      opening?.height != null ? `高 ${formatMm(opening.height)}` : null,
    ].filter(Boolean)
    lines.push(`- ${id}（${type}）${bits.length ? `：${bits.join(' · ')}` : ''}`)
  }
  if (openingEntries.length > 12) lines.push(`- …另有 ${openingEntries.length - 12} 个洞口`)

  const flags = Array.isArray(model.quality_flags) ? model.quality_flags : []
  if (flags.length > 0) {
    lines.push('质量提示：')
    for (const flag of flags.slice(0, 6)) {
      const code = typeof flag?.code === 'string' ? flag.code : 'flag'
      const msg = typeof flag?.message === 'string' && flag.message.trim() ? flag.message.trim() : code
      lines.push(`- ${msg}`)
    }
  }

  const looksCoarseShell =
    Object.keys(walls).length <= 4 &&
    Object.keys(openings).length === 0 &&
    Object.keys(spaces).length <= 1 &&
    (dirty || /import|floorplan/i.test(String(sync?.reason ?? '')))

  if (looksCoarseShell) {
    lines.push('')
    lines.push(
      '⚠ 以上更像 coarse 占位壳（非测绘图级识别）。若目标是「解析/提取可建模信息」，请先查看矢量识别报告 `scripts/su_phases/floorplan_parse_report.md`，不要把本壳当作已读懂图纸。',
    )
  } else if (dirty) {
    lines.push('')
    lines.push(
      '尚未写入 SketchUp 场景几何。请核对以上提取结果；确认后回复「继续落模」或「下一阶段」。',
    )
  }

  return lines.join('\n')
}

function readFloorplanParseReport(task: AgentTask): string | null {
  const candidates = new Set<string>()
  try {
    const resolved = resolveTaskToolWorkingDirectory(task)
    if (resolved?.trim()) candidates.add(resolved.trim())
  } catch {
    // ignore
  }
  if (task.workspaceRoot?.trim()) candidates.add(task.workspaceRoot.trim())
  for (const root of candidates) {
    for (const rel of [
      'scripts/su_phases/floorplan_parse_report.md',
      'floorplan_parse_report.md',
    ]) {
      const path = join(root, rel)
      if (!existsSync(path)) continue
      try {
        const text = readFileSync(path, 'utf8').trim()
        if (text.length >= 40) return text
      } catch {
        continue
      }
    }
  }
  return null
}

function formatSketchUpBody(task: AgentTask): string {
  const unique = dedupeSketchUpHistory(task.history).filter((step) => step.kind === 'tool')
  const parseBash = [...unique]
    .reverse()
    .find((step) => {
      if (step.status !== 'completed') return false
      if (!/^bash$/i.test(String(step.input?.toolName ?? '').split('__').pop() || '')) return false
      const argsJson = typeof step.input?.argsJson === 'string' ? step.input.argsJson : ''
      return /floorplan_parse|ezdxf|dwg2dxf/i.test(argsJson)
    })
  const importStep = [...unique]
    .reverse()
    .find(
      (step) =>
        step.status === 'completed' &&
        /import_source_pipeline|import_floorplan_to_model/i.test(
          String(step.input?.toolName ?? ''),
        ),
    )
  const projectState = [...unique]
    .reverse()
    .find(
      (step) =>
        step.status === 'completed' &&
        /get_project_state/i.test(String(step.input?.toolName ?? '')),
    )
  const scene = [...unique]
    .reverse()
    .find(
      (step) =>
        step.status === 'completed' &&
        (normalizeSketchUpStepKey(step.title) === 'scene' ||
          /get_scene_info/i.test(String(step.input?.toolName ?? ''))),
    )
  const organize = [...unique]
    .reverse()
    .find(
      (step) =>
        (step.status === 'completed' || step.status === 'failed') &&
        normalizeSketchUpStepKey(step.title) === 'organize',
    )
  const executeStep = [...unique]
    .reverse()
    .find(
      (step) =>
        (step.status === 'completed' || step.status === 'failed') &&
        /execute_project_model/i.test(String(step.input?.toolName ?? '')),
    )

  const parts: string[] = []
  const goal = task.goal || ''
  const continueModel =
    looksLikeSketchUpContinueExecuteGoal(goal) ||
    looksLikeSketchUpContinueExecuteGoal(task.title || '')
  const ranExecuteOrScene = unique.some(
    (step) =>
      step.status === 'completed' &&
      wasSketchUpCadPipelineStepEffective(step) &&
      (/execute_project_model/i.test(String(step.input?.toolName ?? '')) ||
        normalizeSketchUpStepKey(step.title) === 'scene' ||
        /get_scene_info/i.test(String(step.input?.toolName ?? ''))),
  )
  const reportMd = readFloorplanParseReport(task)
  // Continue/modeling must not dump the same report and ask again.
  const askParseConfirm = Boolean(reportMd || parseBash) && !continueModel && !ranExecuteOrScene
  if (askParseConfirm && reportMd) {
    const clipped = reportMd.length > 3500 ? `${reportMd.slice(0, 3500)}\n…` : reportMd
    parts.push(`### 图纸矢量识别（请确认）\n${clipped}`)
  } else if (askParseConfirm && parseBash) {
    const text = stepOutputText(parseBash)
    if (text) {
      parts.push(
        `### 图纸矢量识别（请确认）\n${text}\n\n完整报告见 scripts/su_phases/floorplan_parse_report.md。`,
      )
    }
  } else if (reportMd && continueModel && !ranExecuteOrScene) {
    parts.push('已采用既有识别报告（不再重新确认），继续落模。')
  }

  const importOut = importStep ? stepOutputText(importStep) : ''
  const importSoftFailed = Boolean(importStep && looksLikeMcpSoftToolFailure(importOut))
  const importMeta =
    importStep && !importSoftFailed ? formatImportMetaFromText(importOut) : []
  const fromState = projectState
    ? parseDesignModelFromStepText(stepOutputText(projectState))
    : null
  const fromDisk =
    importStep || projectState || /导入|图纸|extract|design_model|平面图/i.test(task.goal || '')
      ? readDesignModelFromWorkspace(task)
      : null
  const designModel = fromDisk || fromState
  if (importSoftFailed) {
    parts.push(
      `### 导入失败\n${importOut}\n\n请确认工作区有图纸源文件；系统应自动创建 design_model.json 后再导入。不要把失败导入当作已落模。`,
    )
  } else if (!reportMd && designModel && (importStep || projectState || fromDisk)) {
    parts.push(formatDesignModelConfirmDigest(designModel, importMeta))
  } else if (!reportMd && importStep) {
    if (/Floorplan import failed|import failed|source_path/i.test(importOut)) {
      parts.push(
        `### 提取失败\n${importOut}\n\n请重新解析图纸（矢量识别），不要把失败导入当作识别结果。`,
      )
    } else {
      const metaLines = importMeta.length
        ? importMeta
        : ['图纸已导入 design_model（输出过长已截断，请打开 design_model.json 核对）。']
      parts.push(
        ['### 提取结果（请确认）', ...metaLines, '', '确认后回复「继续落模」或「下一阶段」。'].join(
          '\n',
        ),
      )
    }
  }

  if (executeStep) {
    const text = stepOutputText(executeStep)
    if (text) parts.push(`### 落模执行\n${formatExecuteProjectDigestText(text)}`)
  }
  if (scene) {
    const text = stepOutputText(scene)
    if (text) parts.push(`### 建模结果（场景）\n${formatSceneDigestText(text)}`)
  }
  if (organize) {
    const text = stepOutputText(organize)
    if (text) parts.push(`### 分组结果\n${formatOrganizeDigestText(text)}`)
  }
  return parts.join('\n\n')
}

export const sketchUpDomainAdapter: LongTaskDomainAdapter = {
  id: 'sketchup',
  match(goal: string) {
    return looksLikeSketchUpGoal(goal)
  },
  buildGoal(userText, prior) {
    return buildSketchUpLongTaskGoal(userText, prior)
  },
  reuseSessionTask: false,
  repairPlan(plan: TaskPlan, task: AgentTask): TaskPlan {
    return repairSketchUpCadPlan(plan, task)
  },
  mergeHistoryOnRetry(_task, _plan, priorHistory) {
    // Drop false-completed import/execute soft-fails so retry reopens the truth pipeline.
    return dedupeSketchUpHistory(demoteIneffectiveSketchUpCompletedSteps(priorHistory))
  },
  formatOutcome(task: AgentTask): DomainOutcome {
    return {
      digest: formatSketchUpDigest(task),
      body: formatSketchUpBody(task),
    }
  },
  softSkipStep(step, error) {
    const toolName = typeof step.input?.toolName === 'string' ? step.input.toolName : ''
    if (/截图存档|capture_design/i.test(step.title) || /capture_design/i.test(toolName)) {
      return true
    }
    // Organize before execute burns the run; skip so落模 can still proceed.
    if (
      /organize_project_entities/i.test(toolName) &&
      /Run execute_project_model first|No entities with entity_id to organize|No design_model\.json and scene query returned no entities/i.test(
        error,
      )
    ) {
      return true
    }
    // Branch edits must fail visibly when args/selection are missing — do not soft-skip.
    if (step.lane === 'branch') {
      return false
    }
    // Soft-skip empty hallucinated primitives so one bad optional step does not abort the run.
    const argsJson = typeof step.input?.argsJson === 'string' ? step.input.argsJson : '{}'
    const args = parseToolArgsJsonLenient(argsJson)
    const emptyOrSparse = Object.keys(args).length === 0
    if (
      emptyOrSparse &&
      /place_component|place_lighting|apply_material|move_entity|rotate_entity|scale_entity|create_door|create_window|create_box|copy_entity/i.test(
        toolName,
      )
    ) {
      return true
    }
    if (
      /Field required|validation error|缺少 path|缺少 entity_ids|缺少 delta_|缺少 component_name|缺少 material|缺少 import_id/i.test(
        error,
      ) &&
      /place_component|place_lighting|apply_material|move_entity|rotate_entity|scale_entity|create_door|create_window|create_box|copy_entity|delete_entity|rename_entity|set_layer|resolve_entities|query_entities|measure_clearance|extract_floorplan_source|review_import_stages|prepare_import_source/i.test(
        toolName,
      )
    ) {
      return true
    }
    return false
  },
  orchestrationProfile: { reflectAfterBatch: true },
}
