import { existsSync, readFileSync, statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

import { readComposedDesignModel } from '../design-model-files'
import {
  PARSE_INTERPRETATION_PATH,
  PARSE_REPORT_PATH,
  SURFACE_PREVIEW_PATH,
  WALL_OVERLAY_PATH,
  pruneFloorplanWorkspace,
  resolveInterpretation,
  resolveParseJson,
} from '../floorplan-artifacts'
import { computeSurfaceContoursAsync, type SurfaceIssue } from '../planner/surface-contours'
import { RECIPE_TOOL_NAMES } from './recipe-tool-names'

export { PARSE_INTERPRETATION_PATH, PARSE_REPORT_PATH, SURFACE_PREVIEW_PATH }

export interface ParseQualitySummary {
  blockers: string[]
  pending: string[]
  autoFixed: string[]
  surfaces: { floors: number; wallEnclosed: number; ceilings: number; preview?: string; error?: string } | null
}

function readInterpretationIssues(workingDirectory: string): SurfaceIssue[] {
  const path = join(workingDirectory, resolveInterpretation(workingDirectory))
  if (!existsSync(path)) return []
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as { quality_issues?: unknown }
    return Array.isArray(parsed.quality_issues) ? (parsed.quality_issues as SurfaceIssue[]) : []
  } catch {
    return []
  }
}

/**
 * Parse self-check: the vector script's issues plus a floor/ceiling dry run on
 * the imported design model. Blockers stop modeling; pending items are listed
 * for the user at confirmation; auto-fixed items are reported as done.
 */
const QUALITY_FILES = [
  'design_model.json',
  'design_architecture.json',
  'design_furniture.json',
  'design_ceiling.json',
  'design_mep.json',
  'design_elevations.json',
  'design_finishes.json',
  'design_presentation.json',
  PARSE_INTERPRETATION_PATH,
]

let qualityCache: { key: string; summary: ParseQualitySummary } | null = null

export function designModelStamp(workingDirectory: string): string {
  return QUALITY_FILES.map((relative) => {
    const path = join(workingDirectory, relative)
    if (!existsSync(path)) return `${relative}:missing`
    return `${relative}:${statSync(path).mtimeMs}`
  }).join('|')
}

export async function summarizeParseQuality(workingDirectory: string): Promise<ParseQualitySummary> {
  const key = `${workingDirectory}\n${designModelStamp(workingDirectory)}`
  if (qualityCache?.key === key) return qualityCache.summary
  const issues = [...readInterpretationIssues(workingDirectory)]
  let surfaces: ParseQualitySummary['surfaces'] = null
  const model = readComposedDesignModel(join(workingDirectory, 'design_model.json'))
  if (model?.walls && typeof model.walls === 'object' && Object.keys(model.walls).length > 0) {
    const previewPath = join(workingDirectory, SURFACE_PREVIEW_PATH)
    const contours = await computeSurfaceContoursAsync(model, { previewSvgPath: previewPath })
    if (contours.status === 'ok') {
      issues.push(...contours.issues)
      surfaces = {
        floors: contours.floors.length,
        wallEnclosed: contours.floors.filter((floor) => floor.source !== 'footprint_minus_walls').length,
        ceilings: contours.ceilings.length,
        ...(existsSync(previewPath) ? { preview: SURFACE_PREVIEW_PATH } : {}),
      }
    } else {
      surfaces = { floors: 0, wallEnclosed: 0, ceilings: 0, error: contours.message }
    }
  }
  const pick = (severity: SurfaceIssue['severity']) =>
    [...new Set(issues.filter((issue) => issue.severity === severity).map((issue) => issue.message))]
  const summary = { blockers: pick('blocker'), pending: pick('warning'), autoFixed: pick('info'), surfaces }
  qualityCache = { key, summary }
  return summary
}

/** Tools the model may use while a floorplan parse is waiting for gaps to be fixed. */
export const PARSE_STAGE_MCP_TOOLS = new Set([
  'import_floorplan_to_model',
  'review_import_stages',
  'validate_import_source_constraints',
  'record_import_correction',
  'get_import_summary',
  'review_imported_wall_space_consistency',
  'apply_design_model_correction',
  'get_project_state',
  'query_entities',
  'get_scene_info',
  'capture_design',
])

export const PARSE_STAGE_LOCAL_TOOLS = new Set(['fs_read', 'fs_list'])

/** Opened after the fixed parse or model pipeline still leaves gaps. */
export const SCRIPT_STAGE_LOCAL_TOOLS = new Set(['bash', 'fs_read', 'fs_list', 'fs_write'])

export interface PipelineStepResult {
  output: string
  failed: boolean
}

export type PipelineStepRunner = (toolName: string, args: Record<string, unknown>) => Promise<PipelineStepResult>

function parseJsonLoose(text: string): Record<string, unknown> | null {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    const parsed = JSON.parse(text.slice(start, end + 1)) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

function matchString(text: string, key: string): string | null {
  const match = text.match(new RegExp(`"${key}"\\s*:\\s*"([^"]+)"`))
  return match?.[1] ?? null
}

export function findMcpToolName(toolNames: readonly string[], short: string): string | null {
  return toolNames.find((name) => name.includes('__') && name.split('__').pop()?.toLowerCase() === short) ?? null
}

export function hasCompletedParsePipeline(history: ReadonlyArray<{ status: string; input?: unknown }>): boolean {
  return history.some((step) => {
    if (step.status !== 'completed') return false
    const input = step.input as { toolName?: unknown } | undefined
    return input?.toolName === RECIPE_TOOL_NAMES.parsePipeline
  })
}

/**
 * Fixed parse order run by code: vector parse → import → review → validate.
 * Each sub-step goes through `runStep` so it is persisted like a model-chosen call.
 */
export async function runFloorplanParsePipeline(input: {
  source?: string
  workingDirectory: string
  toolNames: readonly string[]
  runStep: PipelineStepRunner
}): Promise<string> {
  const { workingDirectory, toolNames, runStep } = input
  const summary: Record<string, unknown> = { pipeline: 'vector_parse → import → review → validate' }

  const vector = await runStep(RECIPE_TOOL_NAMES.parse, input.source ? { source: input.source } : {})
  const vectorInfo = parseJsonLoose(vector.output.split('\n').find((line) => line.includes('"source_kind"')) ?? '')
  summary.vector_parse = vector.failed
    ? { status: 'failed', detail: vector.output.slice(0, 600) }
    : {
        status: 'draft',
        source_file: vectorInfo?.source_file ?? matchString(vector.output, 'source_file'),
        source_kind: vectorInfo?.source_kind,
        needs_vision: vectorInfo?.needs_vision,
        measurement: vectorInfo?.source_kind === 'raster' ? 'ocr_inventory' : 'vector_measurement',
        report: PARSE_REPORT_PATH,
        ...(existsSync(join(workingDirectory, WALL_OVERLAY_PATH))
          ? { overlay: WALL_OVERLAY_PATH }
          : {}),
      }
  if (vector.failed || !existsSync(join(workingDirectory, resolveInterpretation(workingDirectory)))) {
    return JSON.stringify({ status: 'failed', stage: 'vector_parse', ...summary })
  }

  const parseJsonPath = join(workingDirectory, resolveParseJson(workingDirectory))
  let parseJson: Record<string, unknown> | null = null
  if (existsSync(parseJsonPath)) {
    try {
      const parsed = JSON.parse(readFileSync(parseJsonPath, 'utf8')) as unknown
      parseJson = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null
    } catch {
      parseJson = null
    }
  }
  const sourceKind = String(parseJson?.source_kind ?? vectorInfo?.source_kind ?? '')
  const modelingAllowed = parseJson?.modeling_allowed ?? vectorInfo?.modeling_allowed
  let interpretationWalls = 0
  try {
    const interpretation = JSON.parse(readFileSync(join(workingDirectory, resolveInterpretation(workingDirectory)), 'utf8')) as {
      walls?: unknown
    }
    interpretationWalls = Array.isArray(interpretation.walls) ? interpretation.walls.length : 0
  } catch {
    interpretationWalls = 0
  }
  if ((sourceKind === 'raster' || modelingAllowed === false) && interpretationWalls < 4) {
    return JSON.stringify({
      status: 'needs_vision',
      stage: 'vector_parse',
      measurement: 'ocr_inventory',
      reason: '图片解析只完成了盘点和 OCR。墙体几何必须由模型看原图后写入，不能按 OCR 文字落模。',
      source_file: parseJson?.source_file ?? vectorInfo?.source_file,
      source_image: parseJson?.source_file ?? vectorInfo?.source_file,
      ...summary,
    })
  }

  const importTool = findMcpToolName(toolNames, 'import_floorplan_to_model')
  const reviewTool = findMcpToolName(toolNames, 'review_import_stages')
  const validateTool = findMcpToolName(toolNames, 'validate_import_source_constraints')
  if (!importTool || !reviewTool || !validateTool) {
    return JSON.stringify({
      status: 'failed',
      stage: 'mcp',
      message: 'SketchUp MCP 没有提供导入/复核/校验工具，请检查 sketchup-mcp-server 是否已连接',
      ...summary,
    })
  }

  const sourceFile = typeof vectorInfo?.source_file === 'string' ? vectorInfo.source_file : matchString(vector.output, 'source_file')
  const sourcePath = sourceFile ? (isAbsolute(sourceFile) ? sourceFile : join(workingDirectory, sourceFile)) : ''
  const imported = await runStep(importTool, {
    project_path: workingDirectory,
    ...(sourcePath && existsSync(sourcePath) ? { source_path: sourcePath } : {}),
    source_interpretation_path: resolveInterpretation(workingDirectory),
    overwrite: true,
  })
  const importJson = parseJsonLoose(imported.output)
  const importId = (importJson?.import_id as string | undefined) ?? matchString(imported.output, 'import_id')
  summary.import = imported.failed
    ? { status: 'failed', detail: imported.output.slice(0, 600) }
    : { status: importJson?.status ?? 'ok', import_id: importId, counts: importJson?.counts ?? importJson?.generated_counts }
  if (imported.failed || !importId) {
    return JSON.stringify({ status: 'failed', stage: 'import', ...summary })
  }

  const review = await runStep(reviewTool, { project_path: workingDirectory, import_id: importId })
  const reviewJson = parseJsonLoose(review.output)
  summary.review = review.failed
    ? { status: 'failed', detail: review.output.slice(0, 600) }
    : {
        overall_status: reviewJson?.overall_status ?? reviewJson?.status,
        stage_statuses: reviewJson?.stage_statuses,
        recommended_tools: reviewJson?.recommended_tools,
      }

  const validate = await runStep(validateTool, { project_path: workingDirectory, import_id: importId })
  const validateJson = parseJsonLoose(validate.output)
  summary.validate = validate.failed
    ? { status: 'failed', detail: validate.output.slice(0, 600) }
    : {
        status: validateJson?.status,
        checked_count: validateJson?.checked_count,
        failure_count: validateJson?.failure_count,
        failures: Array.isArray(validateJson?.failures) ? validateJson.failures.slice(0, 8) : undefined,
      }

  const quality = await summarizeParseQuality(workingDirectory)
  summary.quality = {
    blockers: quality.blockers,
    pending_count: quality.pending.length,
    pending: quality.pending.slice(0, 20),
    auto_fixed_count: quality.autoFixed.length,
    surfaces: quality.surfaces,
  }

  const reviewOk = !review.failed && String(reviewJson?.overall_status ?? reviewJson?.status ?? '').toLowerCase() === 'complete'
  const validateStatus = String(validateJson?.status ?? '').toLowerCase()
  const validateOk = !validate.failed && (validateStatus === 'passed' || validateStatus === 'no_constraints')
  pruneFloorplanWorkspace(workingDirectory)
  return JSON.stringify({
    status: reviewOk && validateOk && quality.blockers.length === 0 ? 'passed' : 'needs_review',
    import_id: importId,
    measurement: sourceKind === 'raster' ? 'vision_geometry' : 'vector_measurement',
    review_required: true,
    ...summary,
  })
}
