import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

import {
  isTaskToolStepRecord,
  looksLikeSketchUpOrganizeOnly,
  normalizeSketchUpStepKey,
  parseTaskToolStepInput,
  type AgentTask,
  type TaskReflectionResult,
} from '@toolman/shared'

import { readComposedDesignModel } from '../design-model-files'
import { collectTaskOutputPathsFromHistory, discoverTaskOutputFilePaths } from '../task-output-files'
import {
  looksLikeDirectoryListingGoal,
  looksLikeExcelAnalysisGoal,
  looksLikeParsedFurniturePlacementGoal,
  looksLikeWallContourFloorGoal,
  looksLikeSketchUpCadGoal,
  looksLikeSketchUpContinueExecuteGoal,
  looksLikeSketchUpFloorplanModelGoal,
  looksLikeSketchUpFloorplanParseGoal,
  looksLikeSketchUpFloorplanParseOnlyGoal,
  looksLikeSketchUpInteriorFitOutGoal,
} from '../planner/plan-repair'
import { looksLikeMcpSoftToolFailure } from '../soft-tool-failure'
import { resolveTaskToolWorkingDirectory } from '../task-workspace.service'
import { validateGeomEvidence } from './reflection-geom-evidence'

const MIN_OUTPUT_FILE_BYTES = 48
const MIN_CSV_DATA_LINES = 2

function countNonEmptyLines(text: string): number {
  return text.split('\n').filter((line) => line.trim()).length
}

function readStepOutputText(output: unknown): string {
  if (!output || typeof output !== 'object' || Array.isArray(output)) return ''
  const text = (output as { text?: unknown }).text
  return typeof text === 'string' ? text : ''
}

function isErrorToolOutput(text: string): boolean {
  return looksLikeMcpSoftToolFailure(text)
}

function hasSubstantialToolOutput(task: AgentTask): boolean {
  return task.history.some((step) => {
    if (step.status !== 'completed' || !isTaskToolStepRecord(step)) return false
    const text = readStepOutputText(step.output).trim()
    if (text.length < 24) return false
    if (isErrorToolOutput(text)) return false
    return true
  })
}

function isSketchupOrCadGoal(goal: string): boolean {
  return /sketchup|su\b|立方体|墙体|建模|落模|create_box|create_wall|室内|精装修/i.test(goal)
}

/** Parse and review stay in force until the user confirms modeling. */
function floorplanAwaitingUserConfirm(task: AgentTask, goal: string): boolean {
  if (task.metadata?.floorplanConfirmed === true) return false
  if (looksLikeSketchUpFloorplanModelGoal(goal) || looksLikeSketchUpContinueExecuteGoal(goal)) return false
  if (looksLikeSketchUpFloorplanParseOnlyGoal(goal) || looksLikeSketchUpFloorplanParseGoal(goal)) return true
  return (
    looksLikeSketchUpCadGoal(goal) ||
    /落模|execute_project_model|按图建模|在 ?(?:SU|SketchUp) ?中建模/i.test(goal) ||
    (/平面图|户型|图纸|dwg|dxf/i.test(goal) && /建模|落模|识别|解析/.test(goal))
  )
}

function historyHasEffectiveExecute(task: AgentTask): boolean {
  return task.history.some((step) => {
    if (step.status !== 'completed' || !isTaskToolStepRecord(step)) return false
    const toolName = parseTaskToolStepInput(step.input).toolName
    if (!/execute_project_model/i.test(toolName)) return false
    const text = readStepOutputText(step.output).trim()
    if (!text || isErrorToolOutput(text) || isJsonFailedToolOutput(text)) return false
    return /"status"\s*:\s*"success"/i.test(text)
  })
}

function readSceneEntityCounts(task: AgentTask): { groups: number; components: number; faces: number } | null {
  const scene = [...task.history].reverse().find((step) => {
    if (step.status !== 'completed' || !isTaskToolStepRecord(step)) return false
    const toolName = parseTaskToolStepInput(step.input).toolName
    return /get_scene_info/i.test(toolName)
  })
  if (!scene) return null
  const text = readStepOutputText(scene.output).trim()
  if (!text.startsWith('{')) return null
  try {
    const parsed = JSON.parse(text) as {
      scene_info?: { entity_counts?: Record<string, unknown> }
      entity_counts?: Record<string, unknown>
    }
    const counts = parsed.scene_info?.entity_counts || parsed.entity_counts || {}
    return {
      groups: Number(counts.groups ?? 0) || 0,
      components: Number(counts.components ?? 0) || 0,
      faces: Number(counts.faces ?? 0) || 0,
    }
  } catch {
    return null
  }
}

function isJsonFailedToolOutput(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed.startsWith('{')) return false
  try {
    const parsed = JSON.parse(trimmed) as { status?: unknown }
    return typeof parsed.status === 'string' && /^(failed|error)$/i.test(parsed.status)
  } catch {
    return false
  }
}

function parseOrganizeToolPayload(text: string): {
  status: string
  leafCount: number
  topKeys: string[]
  qualityOk: boolean | null
} | null {
  const trimmed = text.trim()
  if (!trimmed.includes('{')) return null
  // History stores a compact JSON object and then a tool-results pointer.
  // JSON.parse of the whole string fails even though the leading object is valid.
  const start = trimmed.indexOf('{')
  const end = trimmed.lastIndexOf('}')
  const jsonText = start >= 0 && end > start ? trimmed.slice(start, end + 1) : trimmed
  // Step output is stored truncated; the full organize result is longer than the cap.
  // Read the fields this check needs straight from the text when JSON no longer parses.
  if (/…（已截断，原文 \d+ 字/.test(trimmed) || jsonText !== trimmed) {
    try {
      JSON.parse(jsonText)
    } catch {
      const truncated = parseTruncatedOrganizePayload(trimmed)
      if (truncated) return truncated
    }
  }
  try {
    const parsed = JSON.parse(jsonText) as {
      status?: unknown
      leaf_count?: unknown
      tree?: unknown
      organization?: {
        leaf_count?: unknown
        tree?: unknown
        quality?: { ok?: unknown; total?: unknown }
      }
      quality?: { ok?: unknown; total?: unknown }
    }
    if (!parsed || typeof parsed !== 'object') return null
    const status = typeof parsed.status === 'string' ? parsed.status.toLowerCase() : ''
    const org = parsed.organization && typeof parsed.organization === 'object' ? parsed.organization : {}
    const tree =
      (org.tree && typeof org.tree === 'object' ? org.tree : null) ||
      (parsed.tree && typeof parsed.tree === 'object' ? parsed.tree : null) ||
      {}
    const quality =
      org.quality && typeof org.quality === 'object'
        ? org.quality
        : parsed.quality && typeof parsed.quality === 'object'
          ? parsed.quality
          : null
    const qualityTotal = typeof quality?.total === 'number' ? quality.total : null
    const leafCount =
      (typeof org.leaf_count === 'number' ? org.leaf_count : null) ??
      (typeof parsed.leaf_count === 'number' ? parsed.leaf_count : null) ??
      qualityTotal ??
      0
    const qualityOk = typeof quality?.ok === 'boolean' ? quality.ok : null
    return {
      status,
      leafCount,
      topKeys: Object.keys(tree as Record<string, unknown>),
      qualityOk,
    }
  } catch {
    return null
  }
}

function parseTruncatedOrganizePayload(text: string): {
  status: string
  leafCount: number
  topKeys: string[]
  qualityOk: boolean | null
} | null {
  const status = text.match(/"status"\s*:\s*"([^"]*)"/)?.[1]
  if (status == null) return null
  const leaf = text.match(/"leaf_count"\s*:\s*(\d+)/)?.[1]
  // Compact / truncated organize payloads often keep quality.total instead of leaf_count.
  const qualityBlock = text.match(/"quality"\s*:\s*\{[^}]*\}/)?.[0] ?? ''
  const total =
    qualityBlock.match(/"total"\s*:\s*(\d+)/)?.[1] ?? text.match(/"total"\s*:\s*(\d+)/)?.[1]
  const treeStart = text.search(/"tree"\s*:\s*\{/)
  const topKeys =
    treeStart < 0
      ? []
      : [...text.slice(treeStart).matchAll(/"(0\d_[^"]+)"\s*:\s*\{/g)].map((match) => match[1]!)
  const quality = qualityBlock.match(/"ok"\s*:\s*(true|false)/)?.[1]
  const leafCount = leaf ? Number(leaf) : total ? Number(total) : 0
  return {
    status: status.toLowerCase(),
    leafCount: Number.isFinite(leafCount) ? leafCount : 0,
    topKeys: [...new Set(topKeys)],
    qualityOk: quality ? quality === 'true' : null,
  }
}

function hasSuccessfulCadMutation(task: AgentTask): boolean {
  // Prefer batch/project tools (`build_and_execute_*`, `execute_*`, organize) over primitives.
  const mutate =
    /create_|delete_|move_|rotate_|scale_|apply_|place_|organize_|build_and_execute_|execute_(project_model|bathroom_plan|bridge_operation_batch|component_instance)/i
  return task.history.some((step) => {
    if (step.status !== 'completed' || !isTaskToolStepRecord(step)) return false
    const toolName = parseTaskToolStepInput(step.input).toolName
    if (!mutate.test(toolName)) return false
    const text = readStepOutputText(step.output).trim()
    if (!text || isErrorToolOutput(text) || isJsonFailedToolOutput(text)) return false
    return true
  })
}

function hasSuccessfulParsedFurnitureEvidence(
  task: AgentTask,
): { ok: true } | { ok: false; reason: string } {
  const placeSteps = task.history.filter((step) => {
    if (!isTaskToolStepRecord(step) || step.status !== 'completed') return false
    return /place_parsed_furniture/i.test(parseTaskToolStepInput(step.input).toolName)
  })
  if (placeSteps.length === 0) {
    return { ok: false, reason: '没有按已解析数据布置家具' }
  }
  let placed = 0
  for (const step of placeSteps) {
    const text = readStepOutputText(step.output).trim()
    if (!text || isErrorToolOutput(text) || isJsonFailedToolOutput(text)) {
      return { ok: false, reason: '家具布置失败' }
    }
    const placedMatch = text.match(/"placed_count"\s*:\s*(\d+)/)
    const alreadyMatch = text.match(/"already_placed_count"\s*:\s*(\d+)/)
    placed += Number(placedMatch?.[1] ?? 0) + Number(alreadyMatch?.[1] ?? 0)
    if (!/"status"\s*:\s*"(success|partial)"/.test(text)) {
      return { ok: false, reason: '家具布置没有返回成功' }
    }
  }
  if (placed <= 0) {
    return { ok: false, reason: '家具布置没有放入任何家具' }
  }
  const sceneChecked = task.history.some((step) => {
    if (step.status !== 'completed' || !isTaskToolStepRecord(step)) return false
    return /get_scene_info/i.test(parseTaskToolStepInput(step.input).toolName)
  })
  if (!sceneChecked) {
    return { ok: false, reason: '家具布置后缺少场景验收' }
  }
  return { ok: true }
}

function hasSuccessfulWallContourFloorEvidence(
  task: AgentTask,
): { ok: true } | { ok: false; reason: string } {
  const floorSteps = task.history.filter((step) => {
    if (!isTaskToolStepRecord(step) || step.status !== 'completed') return false
    const toolName = parseTaskToolStepInput(step.input).toolName
    return /create_box|create_face|push_pull/i.test(toolName)
  })
  if (floorSteps.length === 0) {
    return { ok: false, reason: '没有按墙的轮廓创建地面' }
  }
  for (const step of floorSteps) {
    const text = readStepOutputText(step.output).trim()
    if (!text || isErrorToolOutput(text) || isJsonFailedToolOutput(text)) {
      return { ok: false, reason: '地面创建失败' }
    }
    if (!/entity_ids|entityID|entity_id/i.test(text)) {
      return { ok: false, reason: '地面创建没有返回实体' }
    }
  }
  const sceneChecked = task.history.some((step) => {
    if (step.status !== 'completed' || !isTaskToolStepRecord(step)) return false
    return /get_scene_info/i.test(parseTaskToolStepInput(step.input).toolName)
  })
  if (!sceneChecked) {
    return { ok: false, reason: '地面创建后缺少场景验收' }
  }
  return { ok: true }
}

function hasSuccessfulOrganizeEvidence(task: AgentTask): { ok: true } | { ok: false; reason: string } {
  const organizeSteps = task.history.filter((step) => {
    if (!isTaskToolStepRecord(step)) return false
    if (step.status !== 'completed' && step.status !== 'skipped') return false
    const toolName = parseTaskToolStepInput(step.input).toolName
    return (
      normalizeSketchUpStepKey(step.title) === 'organize' ||
      /organize_project_entities/i.test(toolName)
    )
  })
  if (organizeSteps.length === 0) {
    const attempted = task.history.filter((step) => {
      if (!isTaskToolStepRecord(step)) return false
      const toolName = parseTaskToolStepInput(step.input).toolName
      return (
        normalizeSketchUpStepKey(step.title) === 'organize' ||
        /organize_project_entities/i.test(toolName)
      )
    })
    if (attempted.length === 0) {
      return { ok: false, reason: '缺少 organize_project_entities 步骤证据' }
    }
    const lost = attempted.some((step) =>
      /response was lost|execution outcome is unknown/i.test(
        `${step.error ?? ''} ${readStepOutputText(step.output)}`,
      ),
    )
    return {
      ok: false,
      reason: lost
        ? 'organize_project_entities 回执丢失，分组结果未能确认'
        : 'organize_project_entities 调用失败，分组结果未能确认',
    }
  }
  for (const step of organizeSteps) {
    if (step.status === 'skipped') continue
    const payload = parseOrganizeToolPayload(readStepOutputText(step.output))
    if (!payload) continue
    if (/^(failed|error|dry_run|blocked)$/i.test(payload.status)) continue
    // already_organized is a successful no-op when the Outliner already has leaves.
    if (payload.status === 'skipped' && payload.leafCount <= 0) continue
    if (payload.leafCount <= 0) continue
    // Only-06_其他 is not enough for “按类型分组” goals.
    const onlyOther =
      payload.topKeys.length > 0 && payload.topKeys.every((key) => key.startsWith('06_'))
    if (onlyOther || payload.qualityOk === false) {
      continue
    }
    return { ok: true }
  }
  return {
    ok: false,
    reason: '分组结果无效：未写入可读 Outliner 结构（勿将模型编造分类清单）',
  }
}

function verifyOutputFiles(task: AgentTask): string[] {
  const filterExisting = (paths: string[]) =>
    paths.filter((path) => {
      if (!existsSync(path)) return false
      try {
        return statSync(path).size >= MIN_OUTPUT_FILE_BYTES
      } catch {
        return false
      }
    })

  const fromHistory = filterExisting(collectTaskOutputPathsFromHistory(task))
  if (fromHistory.length > 0) {
    return fromHistory
  }

  try {
    return filterExisting(discoverTaskOutputFilePaths(task))
  } catch {
    return []
  }
}

function readCoarseDesignModelShell(task: AgentTask): boolean {
  const roots = new Set<string>()
  try {
    const resolved = resolveTaskToolWorkingDirectory(task)
    if (resolved?.trim()) roots.add(resolved.trim())
  } catch {
    // ignore
  }
  if (task.workspaceRoot?.trim()) roots.add(task.workspaceRoot.trim())
  for (const root of roots) {
    const path = join(root, 'design_model.json')
    if (!existsSync(path)) continue
    try {
      const dm = (readComposedDesignModel(path) ?? {}) as {
        walls?: Record<string, unknown>
        openings?: Record<string, unknown>
        spaces?: Record<string, { source?: { confidence?: unknown; assumptions?: unknown[] } }>
        metadata?: { execution_sync?: { reason?: unknown } }
      }
      const wallCount = dm.walls ? Object.keys(dm.walls).length : 0
      const openingCount = dm.openings ? Object.keys(dm.openings).length : 0
      const spaces = dm.spaces ? Object.values(dm.spaces) : []
      const lowConfidence = spaces.some((space) => Number(space?.source?.confidence ?? 1) <= 0.35)
      const coarseAssumption = spaces.some((space) =>
        (space?.source?.assumptions ?? []).some((item) =>
          /coarse|No source-verified|占位|baseline/i.test(String(item)),
        ),
      )
      const dirtyImport =
        /floorplan_imported|import/i.test(String(dm.metadata?.execution_sync?.reason ?? '')) &&
        wallCount <= 4 &&
        openingCount === 0
      if ((lowConfidence || coarseAssumption || dirtyImport) && wallCount <= 4 && openingCount === 0) {
        return true
      }
    } catch {
      continue
    }
  }
  return false
}

function hasFloorplanParseReportEvidence(task: AgentTask): boolean {
  const verifiedFiles = verifyOutputFiles(task)
  if (
    verifiedFiles.some((path) => /floorplan_parse_report\.md$|floorplan_parse\.json$/i.test(path))
  ) {
    return true
  }
  // Prior recognition may live on disk outside this task's history (continue-after-confirm).
  const roots = new Set<string>()
  try {
    const resolved = resolveTaskToolWorkingDirectory(task)
    if (resolved?.trim()) roots.add(resolved.trim())
  } catch {
    // ignore
  }
  if (task.workspaceRoot?.trim()) roots.add(task.workspaceRoot.trim())
  for (const root of roots) {
    for (const rel of [
      '.toolman/su/floorplan_parse_report.md',
      '.toolman/su/floorplan_parse.json',
      'scripts/su_phases/floorplan_parse_report.md',
      'scripts/su_phases/floorplan_parse.json',
      'floorplan_parse_report.md',
    ]) {
      const path = join(root, rel)
      if (!existsSync(path)) continue
      try {
        if (statSync(path).size >= 40) return true
      } catch {
        continue
      }
    }
  }
  return task.history.some((step) => {
    if (step.status !== 'completed' || !isTaskToolStepRecord(step)) return false
    const toolName = parseTaskToolStepInput(step.input).toolName
    if (!/^bash$/i.test(toolName.split('__').pop() || toolName)) return false
    const argsJson =
      typeof step.input === 'object' && step.input && 'argsJson' in step.input
        ? String((step.input as { argsJson?: unknown }).argsJson ?? '')
        : ''
    if (!/floorplan_parse|ezdxf|dwg2dxf/i.test(argsJson)) return false
    const text = readStepOutputText(step.output)
    if (!text || isErrorToolOutput(text) || /ERROR:/i.test(text)) return false
    return /已写入|entity_count|图层|房间|净高|75\.|floorplan_parse/i.test(text)
  })
}

function historyUsedFloorplanImport(task: AgentTask): boolean {
  return task.history.some((step) => {
    if (step.status !== 'completed' || !isTaskToolStepRecord(step)) return false
    return /import_source_pipeline|import_floorplan_to_model/i.test(
      parseTaskToolStepInput(step.input).toolName,
    )
  })
}

function readFloorplanParseJson(task: AgentTask): Record<string, unknown> | null {
  const roots = new Set<string>()
  try {
    const resolved = resolveTaskToolWorkingDirectory(task)
    if (resolved?.trim()) roots.add(resolved.trim())
  } catch {
    // ignore
  }
  if (task.workspaceRoot?.trim()) roots.add(task.workspaceRoot.trim())
  for (const root of roots) {
    for (const rel of ['.toolman/su/floorplan_parse.json', 'scripts/su_phases/floorplan_parse.json', 'floorplan_parse.json']) {
      const path = join(root, rel)
      if (!existsSync(path)) continue
      try {
        const raw = JSON.parse(readFileSync(path, 'utf8')) as unknown
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
          return raw as Record<string, unknown>
        }
      } catch {
        continue
      }
    }
  }
  return null
}

function taskWorkspaceRoots(task: AgentTask): string[] {
  const roots = new Set<string>()
  try {
    const resolved = resolveTaskToolWorkingDirectory(task)
    if (resolved?.trim()) roots.add(resolved.trim())
  } catch {
    // ignore
  }
  if (task.workspaceRoot?.trim()) roots.add(task.workspaceRoot.trim())
  return [...roots]
}

function readJsonFile(path: string): Record<string, unknown> | null {
  if (!existsSync(path)) return null
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as unknown
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      return raw as Record<string, unknown>
    }
  } catch {
    return null
  }
  return null
}

function readFirstJson(task: AgentTask, relatives: string[]): Record<string, unknown> | null {
  for (const root of taskWorkspaceRoots(task)) {
    for (const rel of relatives) {
      const parsed = readJsonFile(join(root, rel))
      if (parsed) return parsed
    }
  }
  return null
}

function openingTypes(payload: Record<string, unknown> | null): string[] {
  const openings = payload?.openings
  if (!Array.isArray(openings)) return []
  return openings
    .map((item) => (item && typeof item === 'object' ? String((item as { type?: unknown }).type ?? '') : ''))
    .filter(Boolean)
}

/** Parse-only completion requires confirmable geometry, not merely a written report. */
export function floorplanParseConfirmableGap(
  task: AgentTask,
): { ok: true } | { ok: false; reason: string } {
  const design = readComposedTaskDesign(task)
  const interpretation = readFirstJson(task, [
    '.toolman/su/source_interpretation.json',
    'scripts/su_phases/source_interpretation.json',
    'source_interpretation.json',
  ])
  if (!design && !interpretation) return { ok: true }

  const qa = design?.metadata && typeof design.metadata === 'object'
    ? (design.metadata as { geometry_qa?: { status?: unknown; passed?: unknown; blocker_count?: unknown } }).geometry_qa
    : undefined
  const qaFailed =
    qa?.passed === false ||
    /fail/i.test(String(qa?.status ?? '')) ||
    historyHasImportQualityGap(task)
  if (qaFailed) {
    const blockers = Number(qa?.blocker_count ?? 0)
    return {
      ok: false,
      reason:
        blockers > 0
          ? `平面图几何验收未通过，阻断 ${blockers} 项，需对照图纸复核并修正识别`
          : '平面图几何验收未通过，需对照图纸复核并修正识别',
    }
  }

  const pairing =
    interpretation?.wall_face_pairing && typeof interpretation.wall_face_pairing === 'object'
      ? (interpretation.wall_face_pairing as { door_swing_arc_count?: unknown })
      : undefined
  const swings = Number(pairing?.door_swing_arc_count ?? 0)
  const doors = openingTypes(interpretation).filter((type) => type === 'door').length
    || openingTypes(design).filter((type) => type === 'door').length
  if (swings > 0 && doors === 0) {
    return {
      ok: false,
      reason: `图纸有 ${swings} 条门开启弧，但识别结果没有门洞，需按图块、门扇和开启弧补全`,
    }
  }

  if (design) {
    const reviewGap = floorplanReviewGap(task)
    if (reviewGap) return { ok: false, reason: reviewGap }
  }

  if (interpretation?.needs_vision === true && task.metadata?.floorplanVisionAttached !== true) {
    return {
      ok: false,
      reason: '这张图纸需要视觉读图，当前还没有把图纸图像交给模型核对',
    }
  }
  return { ok: true }
}

function readComposedTaskDesign(task: AgentTask): Record<string, unknown> | null {
  for (const root of taskWorkspaceRoots(task)) {
    const composed = readComposedDesignModel(join(root, 'design_model.json'))
    if (composed) return composed
  }
  return null
}

function completedToolTexts(task: AgentTask, pattern: RegExp): string[] {
  return task.history
    .filter((step) => {
      if (step.status !== 'completed' || !isTaskToolStepRecord(step)) return false
      return pattern.test(parseTaskToolStepInput(step.input).toolName)
    })
    .map((step) => readStepOutputText(step.output))
}

function floorplanReviewGap(task: AgentTask): string | null {
  const reviews = completedToolTexts(task, /review_import_stages/i)
  if (reviews.length === 0) return '导入后还没有调用 review_import_stages，解析数据不能确认'
  const review = reviews[reviews.length - 1] ?? ''
  if (/needs_review/i.test(review) || /"status"\s*:\s*"partial"/i.test(review)) {
    return '导入复核仍为 needs_review，需继续对照图纸修正识别并重新导入'
  }
  const constraints = completedToolTexts(task, /validate_import_source_constraints/i)
  if (constraints.length === 0) return '导入后还没有校验图纸源约束'
  const constraint = constraints[constraints.length - 1] ?? ''
  if (
    /"status"\s*:\s*"(failed|error|needs_review)"/i.test(constraint) ||
    /"failure_count"\s*:\s*[1-9]/i.test(constraint)
  ) {
    return '图纸源约束校验未通过，需继续修正识别'
  }
  return null
}

export function floorplanParseReviewNotes(task: AgentTask): string {
  const lines: string[] = []
  const gap = floorplanParseConfirmableGap(task)
  lines.push(gap.ok ? '几何验收：当前磁盘结果可进入确认。' : `几何验收：${gap.reason}`)
  const design = readComposedTaskDesign(task)
  const qa =
    design?.metadata && typeof design.metadata === 'object'
      ? (design.metadata as { geometry_qa?: { blockers?: unknown } }).geometry_qa
      : undefined
  if (Array.isArray(qa?.blockers)) {
    for (const blocker of qa.blockers.slice(0, 12)) {
      if (!blocker || typeof blocker !== 'object') continue
      const item = blocker as { relation?: unknown; wall_ids?: unknown; detail?: unknown }
      lines.push(
        `- ${String(item.relation ?? 'blocker')} ${Array.isArray(item.wall_ids) ? item.wall_ids.join('/') : ''} ${String(item.detail ?? '')}`.trim(),
      )
    }
  }
  for (const root of taskWorkspaceRoots(task)) {
    for (const rel of [
      '.toolman/su/floorplan_parse_report.md',
      'scripts/su_phases/floorplan_wall_overlay.png',
      'design_model_preview.svg',
    ]) {
      if (existsSync(join(root, rel))) lines.push(`产物：${rel}`)
    }
  }
  lines.push('请对照叠加图、预览、识别报告和 SketchUp 技能清单核对墙、门、窗、房间和标注。')
  return lines.join('\n')
}

function rasterInventoryBlocksCadModeling(task: AgentTask): boolean {
  const payload = readFloorplanParseJson(task)
  if (!payload) return false
  return payload.needs_vision === true && payload.modeling_allowed === false
}

/**
 * Coarse pipeline that admitted a fidelity gap must not count as recognition done.
 * Only the latest import counts: a later re-import replaces earlier design data.
 */
function historyHasImportQualityGap(task: AgentTask): boolean {
  const latest = [...task.history].reverse().find(
    (step) =>
      step.status === 'completed' &&
      isTaskToolStepRecord(step) &&
      /import_source_pipeline|import_floorplan_to_model/i.test(parseTaskToolStepInput(step.input).toolName),
  )
  if (!latest) return false
  const text = readStepOutputText(latest.output)
  return (
    /imported_quality_gap/i.test(text) ||
    /geometry_qa_failed/i.test(text) ||
    /openings_qa_failed/i.test(text) ||
    /furniture_clearance_failed/i.test(text) ||
    /visual_compare_failed/i.test(text) ||
    /executable_for_full_model["']?\s*:\s*false/i.test(text) ||
    /quality_gap["']?\s*:\s*true/i.test(text) ||
    /modeling_allowed["']?\s*:\s*false/i.test(text) ||
    /FALLBACK_TO_COARSE["']?\s*:\s*true/i.test(text)
  )
}

/** Vector parse report must exist; coarse import shell alone is insufficient. */
function hasSuccessfulFloorplanParseEvidence(
  task: AgentTask,
): { ok: true } | { ok: false; reason: string } {
  if (hasFloorplanParseReportEvidence(task)) {
    return { ok: true }
  }

  const onlyCoarseImport = historyUsedFloorplanImport(task)

  if (onlyCoarseImport || readCoarseDesignModelShell(task)) {
    return {
      ok: false,
      reason:
        '仅完成 coarse 占位导入，缺少矢量识别报告（floorplan_parse_report.md）。解析平面图必须先得到可确认的图层/房间/净高/面积数据。',
    }
  }

  return {
    ok: false,
    reason: '缺少平面图矢量识别产物，不能把导入占位壳当作识别完成',
  }
}

function verifyCsvHasData(path: string): boolean {
  try {
    const content = readFileSync(path, 'utf8')
    return countNonEmptyLines(content) >= MIN_CSV_DATA_LINES
  } catch {
    return false
  }
}

/** Block false `pass` when reflection claims success without verifiable artifacts. */
export function validateTaskPassEvidence(task: AgentTask): { ok: true } | { ok: false; reason: string } {
  const goal = (task.goal ?? task.title).trim()
  const completedToolSteps = task.history.filter(
    (step) => step.kind === 'tool' && step.status === 'completed',
  )

  if (completedToolSteps.length === 0) {
    return { ok: false, reason: '没有成功执行任何工具步骤' }
  }

  const verifiedFiles = verifyOutputFiles(task)

  if (looksLikeExcelAnalysisGoal(goal)) {
    if (verifiedFiles.length === 0) {
      return { ok: false, reason: '未在工作目录找到已生成的统计报告文件' }
    }
    const csvOk = verifiedFiles.some((path) => path.toLowerCase().endsWith('.csv') && verifyCsvHasData(path))
    const spreadsheetOk = verifiedFiles.some((path) => /\.xlsx?$/i.test(path) && statSync(path).size > 200)
    if (!csvOk && !spreadsheetOk) {
      return { ok: false, reason: '统计产物为空、仅含表头，或未实际读取 Excel 数据' }
    }
    return { ok: true }
  }

  if (looksLikeDirectoryListingGoal(goal)) {
    if (verifiedFiles.length === 0 && !hasSubstantialToolOutput(task)) {
      return { ok: false, reason: '未找到导出的目录清单文件' }
    }
    return { ok: true }
  }

  if (looksLikeSketchUpOrganizeOnly(goal)) {
    return hasSuccessfulOrganizeEvidence(task)
  }

  if (looksLikeParsedFurniturePlacementGoal(goal)) {
    return hasSuccessfulParsedFurnitureEvidence(task)
  }

  if (looksLikeWallContourFloorGoal(goal)) {
    return hasSuccessfulWallContourFloorEvidence(task)
  }

  if (floorplanAwaitingUserConfirm(task, goal) || looksLikeSketchUpFloorplanParseGoal(goal)) {
    const rasterParse = readFloorplanParseJson(task)
    if (rasterParse?.source_kind === 'raster' && rasterParse.modeling_allowed === false) {
      if (!hasFloorplanParseReportEvidence(task)) {
        return { ok: false, reason: '缺少平面图识别报告' }
      }
      return { ok: true }
    }
    if (historyHasImportQualityGap(task) && !hasFloorplanParseReportEvidence(task)) {
      return {
        ok: false,
        reason:
          'import 返回 imported_quality_gap（requested_mode≠actual_mode/coarse）；不能视为识别完成',
      }
    }
    const parseEvidence = hasSuccessfulFloorplanParseEvidence(task)
    if (!parseEvidence.ok) {
      return parseEvidence
    }
    if (floorplanAwaitingUserConfirm(task, goal)) {
      return floorplanParseConfirmableGap(task)
    }
  }

  if (isSketchupOrCadGoal(goal) && !looksLikeSketchUpFloorplanParseOnlyGoal(goal)) {
    const wantsExecute = /落模|execute_project_model|继续落模|确认.*落模/i.test(goal)
    if (wantsExecute && !historyHasEffectiveExecute(task)) {
      return {
        ok: false,
        reason: '落模未执行 execute_project_model，场景中不会写入墙体',
      }
    }
      if (wantsExecute) {
      const counts = readSceneEntityCounts(task)
      if (counts && counts.groups === 0 && counts.faces === 0) {
        return {
          ok: false,
          reason: '场景验收未看到落模墙体（群组/面均为 0），不能视为建模完成',
        }
      }
      // Import-source review is required only after this task actually called it,
      // or after the modeling pipeline recorded that review. A pipeline that has
      // not reached review is repaired by the completion gate, not by this check
      // inventing a step the current stage cannot run.
      const reviewed = completedToolTexts(task, /review_model_against_import_source/i)
      if (reviewed.length > 0 && reviewed.every((text) => /"status"\s*:\s*"(failed|error)"/i.test(text))) {
        return {
          ok: false,
          reason: '落模后对照导入源复核未通过',
        }
      }
    }
    if (!hasSuccessfulCadMutation(task)) {
      return {
        ok: false,
        reason: 'SketchUp/CAD 建模步骤未成功（工具报错或未调用创建类工具），不能视为完成',
      }
    }
    // CAD floorplan modeling: executing a coarse 6×4 shell must not count as done.
    if (
      looksLikeSketchUpCadGoal(goal) &&
      (historyUsedFloorplanImport(task) || readCoarseDesignModelShell(task)) &&
      !hasFloorplanParseReportEvidence(task)
    ) {
      return {
        ok: false,
        reason:
          '平面图建模缺少矢量识别报告；仅 coarse 占位落模不能视为按图建模完成（需 floorplan_parse_report.md）',
      }
    }
    if (looksLikeSketchUpCadGoal(goal) && rasterInventoryBlocksCadModeling(task) && looksLikeSketchUpFloorplanParseOnlyGoal(goal)) {
      return { ok: true }
    }
    if (looksLikeSketchUpCadGoal(goal) && rasterInventoryBlocksCadModeling(task)) {
      return {
        ok: false,
        reason:
          '光栅/手绘仅完成 OCR 盘点（modeling_allowed=false），须视觉读图补全墙段几何后才能视为按图建模完成',
      }
    }
    const hasSceneCheck = task.history.some((step) => {
      if (step.status !== 'completed' || !isTaskToolStepRecord(step)) return false
      const toolName = parseTaskToolStepInput(step.input).toolName
      return (
        normalizeSketchUpStepKey(step.title) === 'scene' ||
        /get_scene_info/i.test(toolName) ||
        /verify_scene_against_design_model/i.test(toolName)
      )
    })
    // Branch micro-edits may skip a dedicated scene step only when macros actually ran
    // (or the goal itself is a tiny transform). Metadata alone must not relax evidence.
    const branchMicro =
      task.metadata?.branchMacroExecuted === true ||
      (task.metadata?.branchOnlyEdit === true && hasSuccessfulCadMutation(task)) ||
      /左移|右移|旋转|改名|删除|材质|缩放|复制|图层|整理|分组|群组/.test(goal)
    if (!hasSceneCheck && !branchMicro) {
      return {
        ok: false,
        reason: '缺少场景验收（get_scene_info / verify_scene_against_design_model），不能视为建模完成',
      }
    }
    if (looksLikeSketchUpInteriorFitOutGoal(goal)) {
      const organizeEvidence = hasSuccessfulOrganizeEvidence(task)
      if (!organizeEvidence.ok) {
        return organizeEvidence
      }
    }
    // Geometric tolerance when transform/clearance tools ran.
    const geom = validateGeomEvidence(task)
    if (!geom.ok) {
      return geom
    }
    return { ok: true }
  }

  if (/写入|导出|生成|创建|绘制|输出|write|export|create|report|csv|xlsx|表格|文件/.test(goal)) {
    if (verifiedFiles.length === 0 && !hasSubstantialToolOutput(task)) {
      return { ok: false, reason: '任务要求产出文件，但未检测到有效输出' }
    }
  }

  if (!hasSubstantialToolOutput(task) && verifiedFiles.length === 0) {
    return { ok: false, reason: '工具步骤无有效输出，无法确认目标已达成' }
  }

  return { ok: true }
}

export function rejectReflectionPassWithoutEvidence(
  task: AgentTask,
  reflection: TaskReflectionResult,
): TaskReflectionResult {
  if (reflection.verdict !== 'pass') {
    return reflection
  }

  const evidence = validateTaskPassEvidence(task)
  if (evidence.ok) {
    return reflection
  }

  return {
    ...reflection,
    verdict: 'fail',
    reason: evidence.reason,
    summary: reflection.summary
      ? `${reflection.summary}（系统校验：${evidence.reason}）`
      : `系统校验未通过：${evidence.reason}`,
  }
}
