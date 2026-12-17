import { existsSync, statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

import { isBranchOnlyEditMetadata, type AgentTask } from '@toolman/shared'

import {
  looksLikeExplicitModelConfirm,
  looksLikeSketchUpContinueExecuteGoal,
  looksLikeSketchUpFloorplanModelGoal,
  looksLikeSketchUpFloorplanParseGoal,
  sketchUpUserIntentText,
} from '../planner/plan-repair-goals'
import { requestedFloorplanSourceForTask } from '../planner/plan-repair-sketchup'
import {
  normalizePlannerToolArgs,
  SKETCHUP_BRANCH_FORBIDDEN_TOOLS,
} from '../planner/planner-tool-utils'
import { resolveTaskToolWorkingDirectory } from '../task-workspace.service'

export const PRE_CONFIRM_BLOCKED_TOOLS = new Set([
  'execute_project_model',
  'build_and_execute_rectangular_space',
  'create_rectangular_room',
])

const IMPORT_ID_TOOLS = new Set([
  'review_import_stages',
  'validate_import_source_constraints',
  'review_model_against_import_source',
  'verify_scene_against_design_model',
  'get_import_summary',
  'record_import_correction',
  'review_imported_boundary_coverage',
  'review_imported_wall_space_consistency',
  'repair_imported_boundary_coverage',
  'repair_imported_shell_overreach',
  'repair_imported_corner_notch',
  'repair_imported_region',
])

function inferCorrectionStage(args: Record<string, unknown>): string {
  const text = `${args.correction_type ?? ''} ${args.summary ?? ''} ${args.target_id ?? ''}`
  if (/洞口|门|窗|opening|door|window/i.test(text)) return 'openings'
  if (/比例|scale|朝向|orientation/i.test(text)) return 'scale_orientation'
  if (/房间|空间|room|space/i.test(text)) return 'room_candidates'
  if (/边界|缺口|外壳|boundary|shell|gap/i.test(text)) return 'exterior_shell_negative_regions'
  return 'source_fidelity'
}

export function shortToolName(toolName: string): string {
  return (toolName.includes('__') ? (toolName.split('__').pop() ?? toolName) : toolName).toLowerCase()
}

export function taskConfirmsFloorplanModel(task: Pick<AgentTask, 'goal' | 'title' | 'metadata'>): boolean {
  if (task.metadata?.floorplanConfirmed === true) return true
  const text = sketchUpUserIntentText(`${task.title ?? ''}\n${task.goal ?? ''}`)
  if (looksLikeSketchUpFloorplanModelGoal(text)) return true
  return (
    looksLikeExplicitModelConfirm(text) ||
    looksLikeSketchUpContinueExecuteGoal(text) ||
    /确认.*(落模|建模)|继续落模|开始落模|执行落模/i.test(text)
  )
}

export interface ToolGuardDecision {
  allowed: boolean
  reason?: string
  argsJson: string
}

/** Safety rails for one model-chosen tool call. Never changes which tool the model picked. */
export function guardSketchUpToolCall(
  task: AgentTask,
  toolName: string,
  argsJson: string,
  options?: { latestImportId?: string | null },
): ToolGuardDecision {
  const short = shortToolName(toolName)
  const isSketchUp = /sketchup-mcp-server/i.test(toolName)
  let args: Record<string, unknown> = {}
  try {
    const parsed = JSON.parse(argsJson || '{}') as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed as Record<string, unknown>
  } catch {
    return { allowed: false, reason: `参数不是合法 JSON：${argsJson.slice(0, 200)}`, argsJson }
  }

  if (
    isSketchUp &&
    isBranchOnlyEditMetadata(task.metadata) &&
    (SKETCHUP_BRANCH_FORBIDDEN_TOOLS as readonly string[]).includes(short)
  ) {
    return {
      allowed: false,
      reason: `分支编辑任务不能调用 ${short}；只做局部修改（移动、旋转、改名、图层、删除、分组等）。`,
      argsJson,
    }
  }

  const goalText = sketchUpUserIntentText(`${task.title ?? ''}\n${task.goal ?? ''}`)
  const parseInvolved =
    looksLikeSketchUpFloorplanParseGoal(goalText) || task.metadata?.floorplanParseStage === true
  if (isSketchUp && parseInvolved && !taskConfirmsFloorplanModel(task) && PRE_CONFIRM_BLOCKED_TOOLS.has(short)) {
    return {
      allowed: false,
      reason: `${short} 会整屋落模。用户确认识别报告之前不要调用。解析和修补由你决定用脚本，或建墙、门窗、家具工具。`,
      argsJson,
    }
  }

  let workingDirectory = '.'
  try {
    workingDirectory = resolveTaskToolWorkingDirectory(task) || '.'
  } catch {
    workingDirectory = '.'
  }
  const next = isSketchUp ? normalizePlannerToolArgs(toolName, args, workingDirectory) : args
  // Never stack geometry on a dirty SketchUp scene — models often pass false / omit this.
  if (isSketchUp && short === 'execute_project_model') {
    next.clean_before_execute = true
  }
  if (isSketchUp && short === 'import_floorplan_to_model') {
    const source = typeof next.source_path === 'string' ? next.source_path.trim() : ''
    if (!source) {
      const requested = requestedFloorplanSourceForTask(task).trim()
      const candidate = requested ? (isAbsolute(requested) ? requested : join(workingDirectory, requested)) : ''
      if (candidate && existsSync(candidate) && statSync(candidate).isFile()) {
        next.source_path = requested
      }
    }
  }
  if (
    isSketchUp &&
    IMPORT_ID_TOOLS.has(short) &&
    (typeof next.import_id !== 'string' || !next.import_id.trim()) &&
    options?.latestImportId
  ) {
    next.import_id = options.latestImportId
  }
  if (isSketchUp && short === 'record_import_correction' && (typeof next.stage !== 'string' || !next.stage.trim())) {
    next.stage = inferCorrectionStage(next)
  }

  return { allowed: true, argsJson: JSON.stringify(next) }
}
