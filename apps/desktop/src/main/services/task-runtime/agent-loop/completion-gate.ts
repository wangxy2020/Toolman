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
import {
  looksLikeParsedFurniturePlacementGoal,
  looksLikeSketchUpFloorplanParseGoal,
  looksLikeSketchUpFloorplanParseOnlyGoal,
  looksLikeWallContourFloorGoal,
} from '../planner/plan-repair-goals'
import { validateTaskPassEvidence } from '../reflection/reflection-evidence'
import { resolveTaskToolWorkingDirectory } from '../task-workspace.service'
import { sketchUpUserIntentText } from '../planner/plan-repair-goals'
import { looksLikeSketchUpBriefModelGoal } from './brief-model'
import { goalRequestsMep, goalRequestsPresentation } from './model-pipeline'
import { resolveSketchUpTaskStage } from './stage-skills'
import { shortToolName } from './tool-guard'

export interface CompletionGateResult {
  ok: boolean
  gaps: string[]
  /** Parse passed: stop and wait for the user's confirmation instead of modeling. */
  awaitingConfirm: boolean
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
  const evidence = validateTaskPassEvidence(task)
  if (!evidence.ok) gaps.push(evidence.reason)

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
        gaps.push('这是图片/扫描/手绘图纸，必须调用 toolman_view_image 看图并补全识别')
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
          ? '这是图片/扫描/手绘图纸，必须调用 toolman_view_image 看图并补全识别'
          : '必须调用 toolman_view_image 对照墙体叠加图和 QA 预览，核对墙、门窗和房间后再确认',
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
        gaps.push('解析结果还没有家具。对照图纸写入家具；图上没有家具时，看图后用 accept_issue 记录')
      }
    }
    const pendingOpenings = pendingOpeningCount(interpretation, design as Record<string, unknown> | null, parseReport)
    if (pendingOpenings > 0 && !openingReviewAccepted(root)) {
      gaps.push(`还有 ${pendingOpenings} 个洞口待确认。对照图纸核对位置、宽度和开启方向，修正后重新导入，或看图后用 accept_issue 记录`)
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
  const goalText = sketchUpUserIntentText(task.goal?.trim() || task.title || '')
  if (looksLikeSketchUpBriefModelGoal(goalText)) {
    const design = root ? readComposedDesignModel(join(root, 'design_model.json')) : null
    const walls = design?.walls && typeof design.walls === 'object' ? Object.keys(design.walls).length : 0
    if (walls === 0) {
      const brief = lastToolAttempt(task, 'toolman_write_brief_model')
      const parsed = brief ? parseJsonLoose(stepText(brief)) : null
      const missing = Array.isArray(parsed?.missing) ? parsed.missing.map((item) => String(item)) : []
      gaps.push(
        missing.length > 0
          ? `无图纸建模还缺：${missing.join('、')}。向用户确认后再调用 toolman_write_brief_model`
          : '还没有按用户尺寸写入 design_model，调用 toolman_write_brief_model',
      )
      return [...new Set(gaps)]
    }
  }
  const evidence = validateTaskPassEvidence(task)
  if (!evidence.ok) gaps.push(evidence.reason)

  const execute = lastCompletedTool(task, 'execute_project_model')
  const executeAttempt = lastToolAttempt(task, 'execute_project_model')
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
  else if (verify.status !== 'completed' || toolStatus(verify) !== 'passed') {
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
      gaps.push(`场景与 design_model 对账未通过${detail ? `（${detail}）` : ''}，按 missing / bbox_mismatch 修复`)
    }
  }

  const capture = lastCompletedTool(task, 'capture_design')
  if (!capture) gaps.push('还没有调用 capture_design 截取落模视图')
  if (root && capture && !existsSync(join(root, 'scripts/su_phases/model_capture.png'))) {
    const match = stepText(capture).match(/"output_path"\s*:\s*"([^"]+)"/)
    if (!match || !existsSync(match[1]!)) gaps.push('落模截图文件不存在，重新调用 capture_design')
  }
  if (
    capture &&
    task.metadata?.floorplanModelVisionReviewed !== true &&
    task.metadata?.floorplanModelVisionUnsupported !== true
  ) {
    gaps.push(
      looksLikeSketchUpBriefModelGoal(sketchUpUserIntentText(task.goal?.trim() || task.title || ''))
        ? '还没有调用 toolman_view_image 查看落模截图并对照用户给出的房间尺寸。看图后按偏差继续修复，核对通过后再结束'
        : '还没有调用 toolman_view_image 查看落模截图并对照图纸。看图后按偏差继续修复，核对通过后再结束',
    )
  }

  const floors = lastCompletedTool(task, 'toolman_wall_contour_floors')
  const floorPrimitives = task.history.some((step) => {
    if (step.status !== 'completed' || !isTaskToolStepRecord(step)) return false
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
  } else if (!floorPrimitives) {
    gaps.push('还没有按墙内轮廓创建地面（toolman_wall_contour_floors 或 create_line + push_pull）')
  }

  const design = root ? readComposedDesignModel(join(root, 'design_model.json')) : null
  const ceilingZones = design?.ceiling_zones
  if (ceilingZones && typeof ceilingZones === 'object' && Object.keys(ceilingZones).length > 0) {
    const ceilings = lastCompletedTool(task, 'toolman_ceiling_zones')
    if (!ceilings) gaps.push('design_model 有吊顶区域，还没有调用 toolman_ceiling_zones 创建吊顶')
    else if (!['passed', 'needs_confirmation'].includes(toolStatus(ceilings))) {
      gaps.push('吊顶配方没有通过，读取 toolman_ceiling_zones 的返回后修复')
    }
  }

  const spaces = design?.spaces && typeof design.spaces === 'object' ? Object.keys(design.spaces as object) : []
  const intent = sketchUpUserIntentText(task.goal?.trim() || task.title || '')
  if (spaces.length > 0 && goalRequestsMep(intent)) {
    const mepStep = lastCompletedTool(task, 'toolman_place_mep')
    if (!mepStep) gaps.push('还没有按房间放置开关、插座和管线（toolman_place_mep）')
    else if (toolStatus(mepStep) !== 'passed') gaps.push('开关插座或管线没有放完，读取 toolman_place_mep 的返回后修复')
  }
  if (spaces.length > 0 && goalRequestsPresentation(intent)) {
    const presented = lastCompletedTool(task, 'toolman_capture_presentation')
    if (!presented) gaps.push('还没有按房间截取机位图（toolman_capture_presentation）')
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

  const organize = lastCompletedTool(task, 'organize_project_entities')
  const organizeAttempt = lastToolAttempt(task, 'organize_project_entities')
  if (!organize) {
    if (!organizeAttempt) gaps.push('还没有调用 organize_project_entities 按类型分组')
    else {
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
    gaps.push('场景核对必须在地面、吊顶和分组之后进行')
  }
  if (verify && organizeIndex >= 0 && verifyIndex >= 0 && verifyIndex < organizeIndex) {
    gaps.push('场景核对必须在地面、吊顶和分组之后进行')
  }
  return [...new Set(gaps)]
}

export function evaluateCompletionGate(task: AgentTask): CompletionGateResult {
  const root = workspaceRoot(task)
  const goal = task.goal?.trim() || task.title
  const stage = resolveSketchUpTaskStage(task)

  if (stage === 'parse') {
    const gaps = parseStageGaps(task, root)
    return { ok: gaps.length === 0, gaps, awaitingConfirm: gaps.length === 0 }
  }

  if (looksLikeParsedFurniturePlacementGoal(goal) || looksLikeWallContourFloorGoal(goal) || stage === 'edit') {
    const evidence = validateTaskPassEvidence(task)
    return { ok: evidence.ok, gaps: evidence.ok ? [] : [evidence.reason], awaitingConfirm: false }
  }

  if (stage === 'model' || looksLikeSketchUpFloorplanParseGoal(goal)) {
    const gaps = modelStageGaps(task, root)
    if (looksLikeSketchUpFloorplanParseOnlyGoal(goal)) {
      const parseGaps = parseStageGaps(task, root)
      return { ok: parseGaps.length === 0, gaps: parseGaps, awaitingConfirm: parseGaps.length === 0 }
    }
    return { ok: gaps.length === 0, gaps, awaitingConfirm: false }
  }

  const evidence = validateTaskPassEvidence(task)
  return { ok: evidence.ok, gaps: evidence.ok ? [] : [evidence.reason], awaitingConfirm: false }
}
