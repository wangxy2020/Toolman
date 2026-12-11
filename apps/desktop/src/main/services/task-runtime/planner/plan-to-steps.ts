import { randomUUID } from 'node:crypto'

import {
  looksLikeSketchUpPhaseTitle,
  normalizeSketchUpStepKey,
  parseTaskToolStepInput,
  parseToolArgsJsonLenient,
  type AgentTask,
  type TaskPlan,
  type TaskPlanStep,
  type TaskStepLane,
  type TaskStepRecord,
} from '@toolman/shared'

import { normalizePlannerToolStep, isUnsupportedPlannerTool } from './planner-tool-utils'

export type PlanToStepsOptions = {
  /** trunk = main path; branch = suggestion / follow-up. */
  lane?: TaskStepLane
}

/** SketchUp primitives that are safe to skip when the planner emits `{}`. */
export function isSoftIncompleteSketchUpTool(toolName: string): boolean {
  const short = toolName.includes('__') ? (toolName.split('__').pop() ?? toolName) : toolName
  return /^(place_component|place_lighting|apply_material|move_entity|rotate_entity|scale_entity|create_door|create_window|create_box|copy_entity|delete_entity|rename_entity|set_layer|resolve_entities|query_entities|measure_clearance|extract_floorplan_source|review_import_stages|prepare_import_source)$/i.test(
    short,
  )
}

/** Detect empty/placeholder args that will fail MCP/runtime validation. */
export function describeIncompleteToolArgs(toolName: string, argsJson: string): string | null {
  const short = toolName.includes('__') ? (toolName.split('__').pop() ?? toolName) : toolName
  const args = parseToolArgsJsonLenient(argsJson || '{}')

  if (/^bash$/i.test(short)) {
    if (typeof args.command !== 'string' || !args.command.trim()) return 'bash 缺少 command'
  }
  if (/^(fs_list|fs_read|fs_write|fs_edit|fs_delete)$/i.test(short)) {
    if (typeof args.path !== 'string' || !args.path.trim()) return `${short} 缺少 path`
  }
  if (/^move_entity$/i.test(short)) {
    const ids = args.entity_ids
    if (!Array.isArray(ids) || ids.length === 0) return 'move_entity 缺少 entity_ids'
    if (typeof args.delta_x !== 'number' || typeof args.delta_y !== 'number' || typeof args.delta_z !== 'number') {
      return 'move_entity 缺少 delta_x/delta_y/delta_z'
    }
  }
  if (/^rotate_entity$/i.test(short)) {
    const ids = args.entity_ids
    if (!Array.isArray(ids) || ids.length === 0) return 'rotate_entity 缺少 entity_ids'
  }
  if (/^scale_entity$/i.test(short)) {
    const ids = args.entity_ids
    if (!Array.isArray(ids) || ids.length === 0) return 'scale_entity 缺少 entity_ids'
  }
  if (/^place_component$/i.test(short)) {
    if (typeof args.component_name !== 'string' || !args.component_name.trim()) {
      return 'place_component 缺少 component_name'
    }
  }
  if (/^place_lighting$/i.test(short)) {
    if (typeof args.lighting_type !== 'string' || !args.lighting_type.trim()) {
      return 'place_lighting 缺少 lighting_type'
    }
    if (typeof args.position_x !== 'number' || typeof args.position_y !== 'number') {
      return 'place_lighting 缺少 position_x/position_y'
    }
  }
  if (/^apply_material$/i.test(short)) {
    const ids = args.entity_ids
    if (!Array.isArray(ids) || ids.length === 0) return 'apply_material 缺少 entity_ids'
    const hasColor = typeof args.color === 'string' && args.color.trim()
    const hasMaterialId = typeof args.material_id === 'string' && args.material_id.trim()
    if (!hasColor && !hasMaterialId) return 'apply_material 缺少 color/material_id'
  }
  if (/^(create_door|create_window|create_box)$/i.test(short) && Object.keys(args).length === 0) {
    return `${short} 参数为空`
  }
  if (/^extract_floorplan_source$/i.test(short)) {
    if (typeof args.import_id !== 'string' || !args.import_id.trim()) {
      return 'extract_floorplan_source 缺少 import_id'
    }
  }
  if (/^review_import_stages$/i.test(short)) {
    if (typeof args.import_id !== 'string' || !args.import_id.trim()) {
      return 'review_import_stages 缺少 import_id'
    }
  }
  if (/^(import_source_pipeline|prepare_import_source|register_import_source)$/i.test(short)) {
    const source =
      (typeof args.source_path === 'string' && args.source_path.trim()) ||
      (typeof args.source_file === 'string' && args.source_file.trim())
    const importId = typeof args.import_id === 'string' && args.import_id.trim()
    // Re-import after partial pipeline may resume by import_id alone.
    if (!source && !importId) return `${short} 缺少 source_path`
  }
  if (/^import_floorplan_to_model$/i.test(short)) {
    const source =
      (typeof args.source_path === 'string' && args.source_path.trim()) ||
      (typeof args.source_file === 'string' && args.source_file.trim())
    const importId = typeof args.import_id === 'string' && args.import_id.trim()
    if (!source && !importId) {
      return 'import_floorplan_to_model 缺少 source_path 或 import_id'
    }
  }
  return null
}

function withLaneFields(
  record: TaskStepRecord,
  lane: TaskStepLane | undefined,
): TaskStepRecord {
  if (!lane) return record
  if (lane === 'trunk' && looksLikeSketchUpPhaseTitle(record.title)) {
    return {
      ...record,
      lane,
      trunkKey: normalizeSketchUpStepKey(record.title),
    }
  }
  return { ...record, lane }
}

export function taskPlanStepToTaskStepRecord(
  step: TaskPlanStep,
  task?: Pick<AgentTask, 'assistantId' | 'workspaceId' | 'id' | 'workspaceRoot'>,
  options?: PlanToStepsOptions,
): TaskStepRecord {
  if (step.tool) {
    if (task && isUnsupportedPlannerTool(step.tool.toolName, task)) {
      throw new Error(`规划使用了不支持的工具：${step.tool.toolName}`)
    }

    const normalized = task
      ? normalizePlannerToolStep(step.tool.toolName, step.tool.argsJson, task)
      : { toolName: step.tool.toolName, argsJson: step.tool.argsJson }

    const shortName = normalized.toolName.includes('__')
      ? (normalized.toolName.split('__').pop() ?? normalized.toolName)
      : normalized.toolName
    if (shortName.toLowerCase() === 'bash') {
      try {
        const args = JSON.parse(normalized.argsJson) as { command?: unknown }
        if (typeof args.command !== 'string' || !args.command.trim()) {
          throw new Error('规划 bash 步骤缺少 command')
        }
      } catch (error) {
        if (error instanceof Error && error.message.includes('缺少 command')) throw error
        throw new Error('规划 bash 步骤缺少 command')
      }
    }

    const incomplete = describeIncompleteToolArgs(shortName, normalized.argsJson)
    if (incomplete) {
      // Hallucinated empty SketchUp primitives: skip instead of failing the whole plan.
      if (isSoftIncompleteSketchUpTool(shortName)) {
        return withLaneFields(
          {
            id: randomUUID(),
            kind: 'tool',
            title: step.title,
            status: 'skipped',
            input: {
              toolName: normalized.toolName,
              argsJson: normalized.argsJson,
            },
            error: `参数不完整已跳过：${incomplete}`,
            finishedAt: Date.now(),
            retryCount: 0,
          },
          options?.lane,
        )
      }
      throw new Error(`规划步骤参数不完整：${incomplete}`)
    }

    parseTaskToolStepInput({
      toolName: normalized.toolName,
      argsJson: normalized.argsJson,
    })
    return withLaneFields(
      {
        id: randomUUID(),
        kind: 'tool',
        title: step.title,
        status: 'pending',
        input: {
          toolName: normalized.toolName,
          argsJson: normalized.argsJson,
        },
        retryCount: 0,
      },
      options?.lane,
    )
  }

  return withLaneFields(
    {
      id: randomUUID(),
      kind: step.kind,
      title: step.title,
      status: 'pending',
      input: {
        description: step.description,
        plannedKind: step.kind,
      },
      retryCount: 0,
    },
    options?.lane,
  )
}

export function taskPlanToStepRecords(
  plan: TaskPlan,
  task?: Pick<AgentTask, 'assistantId' | 'workspaceId' | 'id' | 'workspaceRoot'>,
  options?: PlanToStepsOptions,
): TaskStepRecord[] {
  return plan.steps.map((step) => taskPlanStepToTaskStepRecord(step, task, options))
}

export function countExecutablePlanSteps(plan: TaskPlan): number {
  return plan.steps.filter((step) => Boolean(step.tool)).length
}
