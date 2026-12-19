import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { isTaskToolStepRecord, parseTaskToolStepInput, type AgentTask } from '@toolman/shared'

import { readComposedDesignModel } from '../design-model-files'
import {
  CORRECTIONS_PATH,
  firstExisting,
  importConstraintRoots,
  resolveInterpretation,
  resolveParseJson,
} from '../floorplan-artifacts'
import { resolveTaskToolWorkingDirectory } from '../task-workspace.service'
import { shortToolName } from './tool-guard'

interface CompletionGateResult {
  ok: boolean
  /** Open facts about work this task started; the model may finish past them with a reason. */
  gaps: string[]
}

function workspaceRoot(task: AgentTask): string | null {
  try {
    return resolveTaskToolWorkingDirectory(task) || null
  } catch {
    return task.workspaceRoot?.trim() || null
  }
}

function stepText(step: AgentTask['history'][number]): string {
  const text = step.output?.text
  return typeof text === 'string' ? text : ''
}

function lastCompletedIndex(task: AgentTask, short: string): number {
  for (let index = task.history.length - 1; index >= 0; index -= 1) {
    const step = task.history[index]!
    if (step.status !== 'completed' || !isTaskToolStepRecord(step)) continue
    if (shortToolName(parseTaskToolStepInput(step.input).toolName) === short) return index
  }
  return -1
}

function viewedAfterLatestParse(task: AgentTask): boolean {
  const parseAt = lastCompletedIndex(task, 'toolman_floorplan_parse_pipeline')
  const viewAt = lastCompletedIndex(task, 'toolman_view_image')
  if (viewAt < 0) return false
  return parseAt < 0 || viewAt > parseAt
}

function lastCompletedTool(task: AgentTask, short: string): AgentTask['history'][number] | null {
  for (let index = task.history.length - 1; index >= 0; index -= 1) {
    const step = task.history[index]!
    if (step.status !== 'completed' || !isTaskToolStepRecord(step)) continue
    if (shortToolName(parseTaskToolStepInput(step.input).toolName) === short) return step
  }
  return null
}

function executeWroteWalls(step: AgentTask['history'][number]): boolean {
  const text = stepText(step)
  if (toolStatus(step) !== 'success' && !/"status"\s*:\s*"success"/.test(text)) return false
  // An empty design can return success with raw_count 0. That did not create walls.
  if (/"raw_count"\s*:\s*0/.test(text) || /"created"\s*:\s*0/.test(text)) return false
  return true
}

function lastImportIndex(task: AgentTask): number {
  for (let index = task.history.length - 1; index >= 0; index -= 1) {
    const step = task.history[index]!
    if (step.status !== 'completed' || !isTaskToolStepRecord(step)) continue
    const name = shortToolName(parseTaskToolStepInput(step.input).toolName)
    if (name === 'import_floorplan_to_model' || name === 'toolman_floorplan_parse_pipeline') return index
  }
  return -1
}

function lastSuccessfulExecuteIndex(task: AgentTask): number {
  const importIndex = lastImportIndex(task)
  for (let index = task.history.length - 1; index > importIndex; index -= 1) {
    const step = task.history[index]!
    if (step.status !== 'completed' || !isTaskToolStepRecord(step)) continue
    if (shortToolName(parseTaskToolStepInput(step.input).toolName) !== 'execute_project_model') continue
    if (executeWroteWalls(step)) return index
  }
  return -1
}

function lastVerifyAfter(task: AgentTask, afterIndex: number): AgentTask['history'][number] | null {
  for (let index = task.history.length - 1; index > afterIndex; index -= 1) {
    const step = task.history[index]!
    if (step.status === 'pending' || !isTaskToolStepRecord(step)) continue
    if (shortToolName(parseTaskToolStepInput(step.input).toolName) === 'verify_scene_against_design_model') return step
  }
  return null
}

function verifyMissingNames(step: AgentTask['history'][number] | null): string[] | null {
  if (!step) return null
  const parsed = parseJsonLoose(stepText(step))
  if (!Array.isArray(parsed?.missing)) return null
  return (parsed.missing as Array<{ name?: unknown }>).map((item) => String(item?.name ?? '')).filter(Boolean)
}

function verifyMismatchKey(step: AgentTask['history'][number]): string | null {
  const parsed = parseJsonLoose(stepText(step))
  if (!parsed || String(parsed.status ?? '').toLowerCase() === 'passed') return null
  const names = (key: string) =>
    Array.isArray(parsed[key])
      ? (parsed[key] as Array<{ name?: unknown }>).map((item) => String(item?.name ?? '')).sort()
      : null
  const missing = names('missing')
  const drift = names('bbox_mismatch')
  const duplicates = names('duplicates')
  if (!missing && !drift && !duplicates) return null
  return JSON.stringify([missing ?? [], drift ?? [], duplicates ?? []])
}

/** The last two scene checks found the same mismatch, so the repair in between did not change it. */
export function verifyMismatchRepeated(task: AgentTask): boolean {
  const keys: string[] = []
  for (let index = task.history.length - 1; index >= 0 && keys.length < 2; index -= 1) {
    const step = task.history[index]!
    if (step.status === 'pending' || !isTaskToolStepRecord(step)) continue
    if (shortToolName(parseTaskToolStepInput(step.input).toolName) !== 'verify_scene_against_design_model') continue
    const key = verifyMismatchKey(step)
    if (!key) return false
    keys.push(key)
  }
  return keys.length === 2 && keys[0] === keys[1]
}

/** A later verify is the scene truth when floors or ceilings were created before execute. */
function sceneKeepsSurface(task: AgentTask, executeIndex: number, prefix: '地面' | '吊顶'): boolean {
  const verify = lastVerifyAfter(task, executeIndex)
  const missing = verifyMissingNames(verify)
  if (!verify || !missing) return false
  if (missing.some((name) => name.startsWith(prefix))) return false
  if (prefix === '地面') {
    const parsed = parseJsonLoose(stepText(verify))
    const counts = parsed?.counts && typeof parsed.counts === 'object' ? (parsed.counts as { scene_floors?: unknown }) : null
    return Number(counts?.scene_floors ?? 0) > 0
  }
  return true
}

/** A clean execute opens groups created before it. */
function lastCompletedToolAfter(
  task: AgentTask,
  short: string,
  afterIndex: number,
): AgentTask['history'][number] | null {
  for (let index = task.history.length - 1; index > afterIndex; index -= 1) {
    const step = task.history[index]!
    if (step.status !== 'completed' || !isTaskToolStepRecord(step)) continue
    if (shortToolName(parseTaskToolStepInput(step.input).toolName) === short) return step
  }
  return null
}

function lastToolAttempt(task: AgentTask, short: string): AgentTask['history'][number] | null {
  for (let index = task.history.length - 1; index >= 0; index -= 1) {
    const step = task.history[index]!
    if (!isTaskToolStepRecord(step) || step.status === 'pending') continue
    if (shortToolName(parseTaskToolStepInput(step.input).toolName) === short) return step
  }
  return null
}

function failedToolGap(task: AgentTask, short: string, missing: string): string | null {
  if (lastCompletedTool(task, short)) return null
  const attempt = lastToolAttempt(task, short)
  if (!attempt) return missing
  const detail = (attempt.error || stepText(attempt)).replace(/\s+/g, ' ').trim().slice(0, 180)
  return `${short} 调用失败${detail ? `：${detail}` : ''}`
}

function parseJsonLoose(text: string): Record<string, unknown> | null {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    const parsed = JSON.parse(text.slice(start, end + 1)) as unknown
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

function wallPoint(value: unknown): [number, number] | null {
  if (!Array.isArray(value) || value.length < 2) return null
  const x = Number(value[0])
  const y = Number(value[1])
  return Number.isFinite(x) && Number.isFinite(y) ? [x, y] : null
}

function wallsConnect(walls: unknown): boolean {
  if (!Array.isArray(walls) || walls.length < 4) return false
  const ends: Array<{ wall: number; point: [number, number] }> = []
  walls.forEach((wall, index) => {
    if (!wall || typeof wall !== 'object') return
    const path = (wall as { path?: unknown }).path
    if (!Array.isArray(path) || path.length < 2) return
    const start = wallPoint(path[0])
    const end = wallPoint(path[path.length - 1])
    if (start) ends.push({ wall: index, point: start })
    if (end) ends.push({ wall: index, point: end })
  })
  let joints = 0
  for (let i = 0; i < ends.length; i += 1) {
    for (let j = i + 1; j < ends.length; j += 1) {
      if (ends[i]!.wall === ends[j]!.wall) continue
      const dx = ends[i]!.point[0] - ends[j]!.point[0]
      const dy = ends[i]!.point[1] - ends[j]!.point[1]
      if (Math.hypot(dx, dy) <= 80) joints += 1
    }
  }
  return joints >= walls.length - 1
}

function acceptedIssue(root: string, pattern: RegExp): boolean {
  const relative = firstExisting(root, [CORRECTIONS_PATH, 'scripts/su_phases/interpretation_corrections.json'])
  const doc = relative ? readJson(join(root, relative)) : null
  const corrections = Array.isArray(doc?.corrections) ? doc.corrections : []
  return corrections.some((item) => {
    if (!item || typeof item !== 'object') return false
    const record = item as { op?: unknown }
    if (record.op !== 'accept_issue') return false
    return pattern.test(JSON.stringify(record))
  })
}

function furnitureAbsenceAccepted(root: string): boolean {
  return acceptedIssue(root, /家具|furniture/i)
}

function openingReviewAccepted(root: string): boolean {
  return acceptedIssue(root, /洞口|门窗|opening|door|window/i)
}

function pendingOpeningCount(
  interpretation: Record<string, unknown> | null,
  design: Record<string, unknown> | null,
  parseReport: Record<string, unknown> | null,
): number {
  const flagged = (items: unknown): number => {
    if (!Array.isArray(items)) return 0
    return items.filter((item) => {
      if (!item || typeof item !== 'object') return false
      const row = item as { needs_confirmation?: unknown; ambiguous?: unknown }
      return row.needs_confirmation === true || row.ambiguous === true
    }).length
  }
  const fromInterpretation = flagged(interpretation?.openings)
  const designOpenings = design?.openings
  const fromDesign =
    designOpenings && typeof designOpenings === 'object' && !Array.isArray(designOpenings)
      ? flagged(Object.values(designOpenings as Record<string, unknown>))
      : flagged(designOpenings)
  const reported = Number(parseReport?.ambiguous_opening_count ?? 0)
  return Math.max(fromInterpretation, fromDesign, Number.isFinite(reported) ? reported : 0)
}

function readJson(path: string): Record<string, unknown> | null {
  if (!existsSync(path)) return null
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

function toolStatus(step: AgentTask['history'][number] | null): string {
  if (!step) return ''
  const parsed = parseJsonLoose(stepText(step))
  const status = parsed?.status ?? parsed?.overall_status
  if (typeof status === 'string') return status.toLowerCase()
  const match = stepText(step).match(/"(?:overall_)?status"\s*:\s*"([^"]+)"/)
  return match?.[1]?.toLowerCase() ?? ''
}

function projectHasImportConstraints(root: string): boolean {
  for (const imports of importConstraintRoots(root)) {
    try {
      if (readdirSync(imports).some((entry) => existsSync(join(imports, entry, 'constraints.json')))) return true
    } catch {
      continue
    }
  }
  return false
}

function parseStageGaps(task: AgentTask, root: string | null): string[] {
  const gaps: string[] = []

  if (root) {
    const interpretation =
      readJson(join(root, resolveInterpretation(root)))
    const parseReport = readJson(join(root, resolveParseJson(root)))
    const walls = Array.isArray(interpretation?.walls) ? interpretation.walls : []
    const rasterStrategy =
      interpretation?.strategy === 'raster_inventory_only' || interpretation?.strategy === 'raster_vision_geometry'
    const rasterWithoutWalls =
      (rasterStrategy || (parseReport?.source_kind === 'raster' && !interpretation?.strategy)) &&
      (walls.length === 0 || interpretation?.modeling_allowed === false)
    if (rasterWithoutWalls) {
      const parseEvidenceOk = task.history.some((step) => step.status === 'completed')
      if (!parseEvidenceOk) gaps.push('没有成功执行任何工具步骤')
      if (
        interpretation?.needs_vision === true &&
        task.metadata?.floorplanVisionReviewed !== true &&
        task.metadata?.floorplanVisionUnsupported !== true
      ) {
        gaps.push('这是图片/扫描/手绘图纸，还没有看图补全识别（toolman_view_image）')
      }
      gaps.push('图片解析还没有写入本次墙体，需要看图后用 toolman_correct_interpretation 写入墙体，再重新解析并导入，生成 design_model 的 QA 预览')
      return [...new Set(gaps)]
    }
  }

  const reviewGap = failedToolGap(task, 'review_import_stages', '还没有调用 review_import_stages 复核导入结果')
  if (reviewGap) gaps.push(reviewGap)
  else {
    const reviewStatus = toolStatus(lastCompletedTool(task, 'review_import_stages'))
    if (reviewStatus !== 'complete') {
      gaps.push(`review_import_stages 状态为 ${reviewStatus || '未知'}，需要按 recommended_tools 修复后重新复核`)
    }
  }

  const constraintGap = failedToolGap(
    task,
    'validate_import_source_constraints',
    '还没有调用 validate_import_source_constraints 校验源约束',
  )
  if (constraintGap) gaps.push(constraintGap)
  else {
    const constraintStatus = toolStatus(lastCompletedTool(task, 'validate_import_source_constraints'))
    const constraintsExist = Boolean(root && projectHasImportConstraints(root))
    if (constraintStatus === 'no_constraints' && constraintsExist) {
      gaps.push('源约束文件存在，但校验结果是 no_constraints，需要用项目目录里的 constraints.json 重新校验')
    } else if (!['passed', 'no_constraints'].includes(constraintStatus)) {
      gaps.push(`源约束校验状态为 ${constraintStatus || '未知'}，需要修正识别后重新导入并校验`)
    }
  }

  if (root) {
    const interpretation =
      readJson(join(root, resolveInterpretation(root)))
    const parseReport = readJson(join(root, resolveParseJson(root)))

    const design = readComposedDesignModel(join(root, 'design_model.json'))
    const qa =
      design?.metadata && typeof design.metadata === 'object'
        ? (design.metadata as { geometry_qa?: { passed?: unknown; status?: unknown } }).geometry_qa
        : undefined
    if (!design) gaps.push('design_model.json 不存在，需要先导入识别结果')
    else if (qa && (qa.passed === false || /fail/i.test(String(qa.status ?? '')))) {
      gaps.push('design_model 几何 QA 未通过，查看 metadata.geometry_qa.blockers 并修正识别')
    }

    const visionOpen =
      task.metadata?.floorplanVisionUnsupported !== true &&
      (task.metadata?.floorplanVisionReviewed !== true || !viewedAfterLatestParse(task))
    const overlayExists = existsSync(join(root, 'scripts/su_phases/floorplan_wall_overlay.png'))
    const previewExists = existsSync(join(root, 'scripts/su_phases/design_model_preview.svg'))
    if (visionOpen && (interpretation?.needs_vision === true || overlayExists || previewExists)) {
      gaps.push(
        interpretation?.needs_vision === true
          ? '这是图片/扫描/手绘图纸，还没有看图补全识别（toolman_view_image）'
          : '本次解析后的墙体叠加图和 QA 预览还没有看过（toolman_view_image）',
      )
    }
    const rasterVision =
      interpretation?.strategy === 'raster_vision_geometry' || parseReport?.source_kind === 'raster'
    if (rasterVision && Array.isArray(interpretation?.walls) && interpretation.walls.length >= 4) {
      const rooms = Array.isArray(interpretation?.rooms) ? interpretation.rooms : []
      const openings = Array.isArray(interpretation?.openings) ? interpretation.openings : []
      const furniture = Array.isArray(interpretation?.furniture) ? interpretation.furniture : []
      if (rooms.length === 0) gaps.push('图片解析还没有房间。看图后用 add_room 写入房间名称和轮廓，再重新解析并导入')
      if (openings.length === 0) gaps.push('图片解析还没有门窗。看图后用 add_opening 写入门窗类型、位置和尺寸，再重新解析并导入')
      if (furniture.length === 0 && !furnitureAbsenceAccepted(root)) {
        gaps.push('图片解析还没有家具。看图后用 add_furniture 写入家具名称、尺寸和位置；图上没有家具时用 accept_issue 记录')
      }
      if (!wallsConnect(interpretation.walls)) {
        gaps.push('图片解析的墙段端点没有相接，还没有围出闭合房间。补写外墙和隔墙后重新解析并导入')
      }
    }
    const vectorOrReady =
      parseReport?.source_kind === 'vector' ||
      (Array.isArray(interpretation?.walls) && interpretation.walls.length >= 4 && interpretation?.modeling_allowed !== false)
    if (vectorOrReady && !rasterVision) {
      const rooms = Array.isArray(interpretation?.rooms) ? interpretation.rooms : []
      const spaces = design?.spaces && typeof design.spaces === 'object' ? Object.keys(design.spaces as object) : []
      const furniture = Array.isArray(interpretation?.furniture) ? interpretation.furniture : []
      const components =
        design?.components && typeof design.components === 'object' ? Object.keys(design.components as object) : []
      if (rooms.length === 0 && spaces.length === 0) {
        gaps.push('解析结果还没有房间。对照图纸写入房间名称和轮廓，再重新解析并导入')
      }
      if (furniture.length === 0 && components.length === 0 && !furnitureAbsenceAccepted(root)) {
        gaps.push('解析结果里没有家具（图上有家具而用户要家具时写入；没有或不需要时可用 accept_issue 记录）')
      }
    }
    const pendingOpenings = pendingOpeningCount(interpretation, design as Record<string, unknown> | null, parseReport)
    if (pendingOpenings > 0 && !openingReviewAccepted(root)) {
      gaps.push(`有 ${pendingOpenings} 个洞口的位置、宽度或开启方向没有核对（核对后修正，或用 accept_issue 记录）`)
    }
    const qualityIssues = Array.isArray(interpretation?.quality_issues)
      ? (interpretation.quality_issues as Array<{ severity?: unknown; message?: unknown }>)
      : []
    for (const issue of qualityIssues) {
      if (issue?.severity === 'blocker' && typeof issue.message === 'string') {
        gaps.push(`识别自检阻断：${issue.message}`)
      }
    }
    const pairing =
      interpretation?.wall_face_pairing && typeof interpretation.wall_face_pairing === 'object'
        ? (interpretation.wall_face_pairing as { door_swing_arc_count?: unknown })
        : undefined
    const swings = Number(pairing?.door_swing_arc_count ?? 0)
    const openings = design?.openings && typeof design.openings === 'object' ? design.openings : {}
    const doors = Object.values(openings as Record<string, { type?: unknown }>).filter(
      (item) => item?.type === 'door',
    ).length
    if (swings > 0 && doors === 0) gaps.push(`图纸有 ${swings} 条门开启弧，但 design_model 里没有门洞`)
  }
  return [...new Set(gaps)]
}

function modelStageGaps(task: AgentTask, root: string | null): string[] {
  const gaps: string[] = []
  const brief = lastToolAttempt(task, 'toolman_write_brief_model')
  if (brief) {
    const design = root ? readComposedDesignModel(join(root, 'design_model.json')) : null
    const walls = design?.walls && typeof design.walls === 'object' ? Object.keys(design.walls).length : 0
    if (walls === 0) {
      const parsed = parseJsonLoose(stepText(brief))
      const missing = Array.isArray(parsed?.missing) ? parsed.missing.map((item) => String(item)) : []
      gaps.push(
        missing.length > 0
          ? `无图纸建模还缺：${missing.join('、')}。向用户确认后再调用 toolman_write_brief_model`
          : '还没有按用户尺寸写入 design_model，调用 toolman_write_brief_model',
      )
      return [...new Set(gaps)]
    }
  }
  // Walls and openings come first; floors, ceilings, grouping and checks follow from them.
  // Until walls are in the scene, those later gaps only hide the next step.
  if (lastSuccessfulExecuteIndex(task) < 0) {
    const importIndex = lastImportIndex(task)
    const triedSince = task.history.some((step, index) => {
      if (index <= importIndex || step.status === 'pending' || !isTaskToolStepRecord(step)) return false
      const name = shortToolName(parseTaskToolStepInput(step.input).toolName)
      return name === 'execute_project_model' || name === 'toolman_floorplan_model_pipeline' || /^(create_wall|create_box|push_pull)$/.test(name)
    })
    if (!triedSince) {
      const design = root ? readComposedDesignModel(join(root, 'design_model.json')) : null
      const walls = design?.walls && typeof design.walls === 'object' ? Object.keys(design.walls).length : 0
      return [
        walls > 0
          ? `design_model 已有 ${walls} 面墙，还没有写入 SketchUp。调用 toolman_floorplan_model_pipeline：先建墙和门窗，再地面、天花、分组、核对、截图`
          : '还没有可落模的 design_model。调用 toolman_floorplan_parse_pipeline 解析并导入图纸',
      ]
    }
  }

  const executeAttempt = lastToolAttempt(task, 'execute_project_model')
  const executeIndexNow = lastSuccessfulExecuteIndex(task)
  const execute = executeIndexNow >= 0 ? task.history[executeIndexNow]! : null
  const executeIndex = executeAttempt ? task.history.lastIndexOf(executeAttempt) : -1
  const scriptedScene = task.history.some((step, index) => {
    if (index <= executeIndex || step.status !== 'completed' || !isTaskToolStepRecord(step)) return false
    const name = shortToolName(parseTaskToolStepInput(step.input).toolName)
    return name === 'bash' || /^(create_|place_|push_pull)/.test(name)
  })
  const executeStatus = executeAttempt ? toolStatus(executeAttempt) : ''
  const executeBlocked = Boolean(executeAttempt) && /^(failed|error|blocked|not_executed)/.test(executeStatus || executeAttempt?.status || '')
  if (!execute && !executeBlocked) gaps.push('还没有执行 execute_project_model')
  else if (executeBlocked && !scriptedScene) {
    const executeText = stepText(executeAttempt!)
    const parsedExecute = parseJsonLoose(executeText)
    const reason =
      (typeof parsedExecute?.message === 'string' && parsedExecute.message) ||
      (typeof parsedExecute?.reason === 'string' && parsedExecute.reason) ||
      executeText.match(/"reason"\s*:\s*"([^"]+)"/)?.[1] ||
      executeStatus
    const executeLost = /response was lost|execution outcome is unknown/i.test(String(reason))
    const bridgeDown =
      !executeLost &&
      /Connection refused|Failed to connect|bridge query failed|ECONNREFUSED/i.test(String(reason))
    gaps.push(
      executeLost
        ? `execute_project_model 回执丢失，写入结果未知（${String(reason).slice(0, 160)}）。确认 SketchUp 仍开着后先核对场景，不要直接 force_rebuild。`
        : bridgeDown
          ? `execute_project_model 未写入场景：SketchUp 桥接未连接（${String(reason).slice(0, 160)}）。确认 SketchUp 已开且 SuBridge 已加载后，调用 toolman_floorplan_model_pipeline({"force_rebuild":true})。`
          : `execute_project_model 未写入场景：${reason}。先修正 design_model（toolman_correct_interpretation / 重新导入），再调用 toolman_floorplan_model_pipeline 或 execute_project_model(clean_before_execute=true)。不要用零散 create_wall 往脏场景上叠墙`,
    )
  } else if (execute && /^(failed|error|blocked)/.test(toolStatus(execute))) {
    gaps.push('execute_project_model 未成功，读取返回的 reason 后修复')
  }

  // A failed verify step is still a verify that ran; report what it found.
  const verify = lastToolAttempt(task, 'verify_scene_against_design_model')
  if (!verify) gaps.push('还没有调用 verify_scene_against_design_model 核对场景与 design_model')
  else if (verifyMismatchRepeated(task)) {
    // Same mismatch after a repair round: another rebuild will not change it.
  } else if (verify.status !== 'completed' || toolStatus(verify) !== 'passed') {
    const text = stepText(verify)
    const parsed = parseJsonLoose(text)
    const bridgeLost =
      /response was lost|bridge query failed|execution outcome is unknown|ECONNRESET|timed?\s*out/i.test(
        text,
      ) || String(parsed?.status ?? '').toLowerCase() === 'error'
    if (bridgeLost && !Array.isArray(parsed?.missing) && !Array.isArray(parsed?.bbox_mismatch)) {
      gaps.push(
        '场景核对失败：SketchUp 桥接超时或无响应（不是 missing/bbox 几何对账结果）。请确认只开一个 Toolman、SuBridge 版本一致并已启动，然后重新调用 verify_scene_against_design_model 或 toolman_floorplan_model_pipeline',
      )
    } else {
      const missing = Array.isArray(parsed?.missing)
        ? (parsed.missing as Array<{ name?: unknown }>).map((item) => String(item?.name ?? '')).filter(Boolean)
        : []
      const drift = Array.isArray(parsed?.bbox_mismatch)
        ? (parsed.bbox_mismatch as Array<{ name?: unknown }>).map((item) => String(item?.name ?? '')).filter(Boolean)
        : []
      const duplicates = Array.isArray(parsed?.duplicates)
        ? (parsed.duplicates as Array<{ name?: unknown }>).map((item) => String(item?.name ?? '')).filter(Boolean)
        : []
      const detail = [
        missing.length ? `缺失 ${missing.slice(0, 8).join('、')}` : '',
        drift.length ? `位置偏差 ${drift.slice(0, 8).join('、')}` : '',
        duplicates.length ? `同名且位置重叠 ${duplicates.slice(0, 8).join('、')}` : '',
      ]
        .filter(Boolean)
        .join('；')
      const onlyFloorsOrCeilings =
        missing.length > 0 &&
        missing.every((name) => name.startsWith('地面') || name.startsWith('吊顶')) &&
        drift.length === 0 &&
        duplicates.length === 0
      const missingWalls = missing.some((name) => name.startsWith('墙'))
      gaps.push(
        onlyFloorsOrCeilings
          ? `场景缺少${missing.join('、')}。墙已经在场景里，再调用 execute_project_model 会清掉已有几何。调用 toolman_wall_contour_floors，再调用 toolman_ceiling_zones，然后 organize_project_entities`
          : missingWalls
            ? `场景缺少${missing.filter((name) => name.startsWith('墙')).slice(0, 8).join('、')}。这些墙已经在 design_model 里，调用 execute_project_model 写入场景，然后创建地面、吊顶并分组`
            : `场景与 design_model 对账未通过${detail ? `（${detail}）` : ''}，按 missing / bbox_mismatch 修复`,
      )
    }
  }

  const executeIndexForRebuild = lastSuccessfulExecuteIndex(task)
  const floors = lastCompletedToolAfter(task, 'toolman_wall_contour_floors', executeIndexForRebuild)
  const floorPrimitives = task.history.some((step, index) => {
    if (index <= executeIndexForRebuild || step.status !== 'completed' || !isTaskToolStepRecord(step)) return false
    const name = shortToolName(parseTaskToolStepInput(step.input).toolName)
    return name === 'push_pull' && /entity_id/i.test(stepText(step))
  })
  if (floors) {
    const status = toolStatus(floors)
    const parsed = parseJsonLoose(stepText(floors))
    const created = Number(parsed?.floors_created ?? 0)
    const expected = Number(parsed?.floors_expected ?? 0)
    const fullCreate =
      Number.isFinite(created) &&
      Number.isFinite(expected) &&
      expected > 0 &&
      created >= expected
    // partial with a full create usually means open-room warnings, not "no floors".
    if (!['passed', 'needs_confirmation'].includes(status) && !(status === 'partial' && fullCreate)) {
      gaps.push('地面配方没有全部成功，读取 toolman_wall_contour_floors 返回的 failed_steps 和 warnings 后修复')
    }
  } else if (!floorPrimitives && !sceneKeepsSurface(task, executeIndexForRebuild, '地面')) {
    gaps.push('还没有按墙内轮廓创建地面（toolman_wall_contour_floors 或 create_line + push_pull）')
  }

  const design = root ? readComposedDesignModel(join(root, 'design_model.json')) : null
  const ceilingZones = design?.ceiling_zones
  if (ceilingZones && typeof ceilingZones === 'object' && Object.keys(ceilingZones).length > 0) {
    const ceilings = lastCompletedToolAfter(task, 'toolman_ceiling_zones', executeIndexForRebuild)
    if (!ceilings && !sceneKeepsSurface(task, executeIndexForRebuild, '吊顶')) {
      gaps.push('design_model 有吊顶区域，还没有调用 toolman_ceiling_zones 创建吊顶')
    }
    else if (ceilings && !['passed', 'needs_confirmation'].includes(toolStatus(ceilings))) {
      gaps.push('吊顶配方没有通过，读取 toolman_ceiling_zones 的返回后修复')
    }
  }

  // MEP and presentation are optional; once the model started them, report how they ended.
  if (lastToolAttempt(task, 'toolman_place_mep')) {
    const mepStep = lastCompletedTool(task, 'toolman_place_mep')
    if (!mepStep || toolStatus(mepStep) !== 'passed') gaps.push('开关插座或管线没有放完，读取 toolman_place_mep 的返回后修复')
  }
  if (lastToolAttempt(task, 'toolman_capture_presentation') || lastToolAttempt(task, 'toolman_export_walkthrough')) {
    const presented = lastCompletedTool(task, 'toolman_capture_presentation')
    if (!presented) gaps.push('机位截图没有完成（toolman_capture_presentation）')
    else if (toolStatus(presented) !== 'passed') gaps.push('机位截图没有完成，读取 toolman_capture_presentation 的返回后修复')
    else if (root) {
      const shots = parseJsonLoose(stepText(presented))?.shots
      const missingShot = Array.isArray(shots)
        ? shots.some((shot) => {
            const path = shot && typeof shot === 'object' ? String((shot as { path?: unknown }).path ?? '') : ''
            return !path || !existsSync(join(root, path))
          })
        : true
      if (missingShot) gaps.push('机位截图文件不存在，重新调用 toolman_capture_presentation')
    }
    const walked = lastCompletedTool(task, 'toolman_export_walkthrough')
    if (!walked) gaps.push('还没有导出游览视频（toolman_export_walkthrough）')
    else if (toolStatus(walked) !== 'passed') gaps.push('游览视频没有合成，读取 toolman_export_walkthrough 的返回后修复')
    else if (root && !existsSync(join(root, 'scripts/su_phases/walkthrough.mp4'))) {
      gaps.push('游览视频文件不存在，重新调用 toolman_export_walkthrough')
    }
  }

  const finishes = design?.finishes && typeof design.finishes === 'object' ? (design.finishes as Record<string, unknown>) : null
  const finishSurfaces = finishes
    ? ['walls', 'floors', 'ceilings', 'furniture'].filter((key) => finishes[key] && typeof finishes[key] === 'object')
    : []
  if (finishSurfaces.length > 0) {
    const painted = lastCompletedTool(task, 'toolman_apply_finishes')
    if (!painted) gaps.push('design_model 已记录材质，还没有调用 toolman_apply_finishes')
    else if (toolStatus(painted) !== 'passed') gaps.push('材质没有按 design_model.finishes 上完，读取 toolman_apply_finishes 的返回后修复')
  }

  const organize = lastCompletedToolAfter(task, 'organize_project_entities', executeIndexForRebuild)
  const organizeAttempt = lastToolAttempt(task, 'organize_project_entities')
  const organizeAttemptIndex = organizeAttempt ? task.history.lastIndexOf(organizeAttempt) : -1
  if (!organize) {
    if (!organizeAttempt || organizeAttemptIndex <= executeIndexForRebuild) {
      gaps.push('还没有调用 organize_project_entities 按类型分组')
    } else {
      const text = `${organizeAttempt.error ?? ''} ${stepText(organizeAttempt)}`
      gaps.push(
        /response was lost|execution outcome is unknown/i.test(text)
          ? 'organize_project_entities 回执丢失，分组结果未能确认'
          : 'organize_project_entities 调用失败，读取返回后修复',
      )
    }
  } else {
    const status = toolStatus(organize)
    const text = stepText(organize)
    const already =
      /"reason"\s*:\s*"already_organized"/i.test(text) ||
      (/"leaf_count"\s*:\s*(\d+)/.test(text) && Number(text.match(/"leaf_count"\s*:\s*(\d+)/)?.[1] ?? 0) > 0)
    if (/^(failed|error|blocked)$/.test(status) || (status === 'skipped' && !already)) {
      gaps.push('分组未成功，读取 organize_project_entities 的返回后修复')
    }
  }

  const verifyIndex = verify ? task.history.lastIndexOf(verify) : -1
  const floorIndex = floors ? task.history.lastIndexOf(floors) : -1
  const organizeIndex = organize ? task.history.lastIndexOf(organize) : -1
  if (verify && floorIndex >= 0 && verifyIndex >= 0 && verifyIndex < floorIndex) {
    gaps.push('最近一次场景核对早于地面、吊顶或分组，核对结果不含它们')
  }
  if (verify && organizeIndex >= 0 && verifyIndex >= 0 && verifyIndex < organizeIndex) {
    gaps.push('最近一次场景核对早于地面、吊顶或分组，核对结果不含它们')
  }
  // Checks and captures read the finished scene; listing them beside unbuilt floors leads to an early verify.
  const buildPending = gaps.some((gap) => BUILD_GAP_RE.test(gap))
  return [...new Set(buildPending ? gaps.filter((gap) => !CHECK_GAP_RE.test(gap)) : gaps)]
}

const BUILD_GAP_RE =
  /^(还没有按墙内轮廓创建地面|地面配方没有|design_model 有吊顶区域|吊顶配方没有|还没有调用 organize_project_entities|organize_project_entities (回执|调用)|分组未成功|design_model 已记录材质|材质没有)/
const CHECK_GAP_RE =
  /^还没有调用 verify_scene_against_design_model/

/** Any of these means the task has started parsing a drawing, whichever route the model took. */
const PARSE_TOOLS = new Set([
  'toolman_floorplan_parse_pipeline',
  'toolman_floorplan_vector_parse',
  'toolman_write_vision_geometry',
  'toolman_correct_interpretation',
  'import_floorplan_to_model',
  'review_import_stages',
  'validate_import_source_constraints',
])
const BUILD_TOOLS = new Set(['execute_project_model', 'toolman_floorplan_model_pipeline', 'toolman_write_brief_model'])
const DRAWING_FILE_RE = /\.(dwg|dxf|pdf|png|jpe?g|webp|tiff?)$/i
const PARSE_SCRIPT_RE = /floorplan_parse_report|floorplan-vector-parse|source_interpretation\.json/

function lastAttemptIndex(task: AgentTask, names: ReadonlySet<string>, bashPattern?: RegExp): number {
  for (let index = task.history.length - 1; index >= 0; index -= 1) {
    const step = task.history[index]!
    if (step.status === 'pending' || step.status === 'skipped' || !isTaskToolStepRecord(step)) continue
    const input = parseTaskToolStepInput(step.input)
    const short = shortToolName(input.toolName)
    if (names.has(short)) return index
    if (bashPattern && short === 'bash' && bashPattern.test(`${input.argsJson}\n${stepText(step)}`)) return index
  }
  return -1
}

function designWallCount(root: string | null): number {
  const design = root ? readComposedDesignModel(join(root, 'design_model.json')) : null
  return design?.walls && typeof design.walls === 'object' ? Object.keys(design.walls).length : 0
}

/** Nothing parsed or built in this task yet: only what the workspace itself shows. */
function workspaceFacts(root: string | null): string[] {
  if (!root || designWallCount(root) > 0) return []
  let drawings: string[] = []
  try {
    drawings = readdirSync(root).filter((name) => !name.startsWith('.') && DRAWING_FILE_RE.test(name))
  } catch {
    return []
  }
  if (drawings.length === 0) return []
  return [`工作区有图纸（${drawings.slice(0, 3).join('、')}），还没有解析成 design_model（toolman_floorplan_parse_pipeline）`]
}

/**
 * Facts about the work this task started, read from its history and the workspace.
 * The request's wording is never consulted: the model decides which facts matter
 * for what the user asked, and may finish with a stated reason while some stay open.
 */
export function evaluateCompletionGate(task: AgentTask): CompletionGateResult {
  const root = workspaceRoot(task)
  const parseAt = lastAttemptIndex(task, PARSE_TOOLS, PARSE_SCRIPT_RE)
  const buildAt = lastAttemptIndex(task, BUILD_TOOLS)

  let gaps: string[]
  if (buildAt >= 0 && buildAt > parseAt) {
    gaps = modelStageGaps(task, root)
  } else if (parseAt >= 0) {
    gaps = parseStageGaps(task, root)
    const walls = designWallCount(root)
    gaps.push(
      walls === 0
        ? '解析后还没有可落模的 design_model'
        : gaps.length === 0
          ? `识别已通过：design_model 有 ${walls} 面墙，还没有写入 SketchUp（toolman_floorplan_model_pipeline）`
          : `design_model 有 ${walls} 面墙，还没有写入 SketchUp（toolman_floorplan_model_pipeline）`,
    )
  } else {
    gaps = workspaceFacts(root)
  }
  return { ok: gaps.length === 0, gaps }
}
