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

import { collectTaskOutputPathsFromHistory, discoverTaskOutputFilePaths } from '../task-output-files'
import {
  looksLikeDirectoryListingGoal,
  looksLikeExcelAnalysisGoal,
  looksLikeSketchUpCadGoal,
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
  return /sketchup|su\b|立方体|墙体|建模|create_box|create_wall|室内|精装修/i.test(goal)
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
  if (!trimmed.startsWith('{')) return null
  try {
    const parsed = JSON.parse(trimmed) as {
      status?: unknown
      leaf_count?: unknown
      tree?: unknown
      organization?: {
        leaf_count?: unknown
        tree?: unknown
        quality?: { ok?: unknown }
      }
      quality?: { ok?: unknown }
    }
    if (!parsed || typeof parsed !== 'object') return null
    const status = typeof parsed.status === 'string' ? parsed.status.toLowerCase() : ''
    const org = parsed.organization && typeof parsed.organization === 'object' ? parsed.organization : {}
    const tree =
      (org.tree && typeof org.tree === 'object' ? org.tree : null) ||
      (parsed.tree && typeof parsed.tree === 'object' ? parsed.tree : null) ||
      {}
    const leafCount =
      (typeof org.leaf_count === 'number' ? org.leaf_count : null) ??
      (typeof parsed.leaf_count === 'number' ? parsed.leaf_count : 0)
    const qualityOk =
      typeof org.quality?.ok === 'boolean'
        ? org.quality.ok
        : typeof parsed.quality?.ok === 'boolean'
          ? parsed.quality.ok
          : null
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
    return { ok: false, reason: '缺少 organize_project_entities 步骤证据' }
  }
  for (const step of organizeSteps) {
    if (step.status === 'skipped') continue
    const payload = parseOrganizeToolPayload(readStepOutputText(step.output))
    if (!payload) continue
    if (/^(failed|error)$/i.test(payload.status)) continue
    if (payload.leafCount <= 0) continue
    // Only-06_其他 with weak quality is not enough for “按类型分组” goals.
    const onlyOther =
      payload.topKeys.length > 0 && payload.topKeys.every((key) => key.startsWith('06_'))
    if (onlyOther && payload.qualityOk === false) {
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
      const dm = JSON.parse(readFileSync(path, 'utf8')) as {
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

/** Coarse pipeline that admitted a fidelity gap must not count as recognition done. */
function historyHasImportQualityGap(task: AgentTask): boolean {
  return task.history.some((step) => {
    if (step.status !== 'completed' || !isTaskToolStepRecord(step)) return false
    if (
      !/import_source_pipeline|import_floorplan_to_model/i.test(
        parseTaskToolStepInput(step.input).toolName,
      )
    ) {
      return false
    }
    const text = readStepOutputText(step.output)
    return (
      /imported_quality_gap/i.test(text) ||
      /openings_qa_failed/i.test(text) ||
      /furniture_clearance_failed/i.test(text) ||
      /visual_compare_failed/i.test(text) ||
      /executable_for_full_model["']?\s*:\s*false/i.test(text) ||
      /quality_gap["']?\s*:\s*true/i.test(text)
    )
  })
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

  if (looksLikeSketchUpFloorplanParseGoal(goal)) {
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
    if (looksLikeSketchUpFloorplanParseOnlyGoal(goal)) {
      return { ok: true }
    }
    // Parse + model goals still need a real mutation after recognition.
  }

  if (isSketchupOrCadGoal(goal) && !looksLikeSketchUpFloorplanParseOnlyGoal(goal)) {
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
    const hasSceneCheck = task.history.some((step) => {
      if (step.status !== 'completed' || !isTaskToolStepRecord(step)) return false
      const toolName = parseTaskToolStepInput(step.input).toolName
      return (
        normalizeSketchUpStepKey(step.title) === 'scene' ||
        /get_scene_info/i.test(toolName)
      )
    })
    // Branch micro-edits (move/rename/…) may complete without a dedicated scene step.
    const branchMicro =
      task.metadata?.branchMacroApplied === true ||
      task.metadata?.branchOnlyEdit === true ||
      /左移|右移|旋转|改名|删除|材质|缩放|复制|图层|整理|分组|群组/.test(goal)
    if (!hasSceneCheck && !branchMicro) {
      return {
        ok: false,
        reason: '缺少场景验收（get_scene_info / P6），不能视为建模完成',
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
