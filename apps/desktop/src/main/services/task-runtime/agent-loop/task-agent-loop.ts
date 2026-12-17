import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  ProviderError,
  providerSupportsOpenAiVision,
  type ChatMessage,
  type ToolCall,
  type ToolDefinition,
} from '@toolman/model-gateway'
import {
  isTaskBudgetExhausted,
  isTaskToolStepRecord,
  parseTaskToolStepInput,
  type AgentTask,
  type TaskStepRecord,
} from '@toolman/shared'

import { runHeadlessToolLoop } from '../../agent-generation/headless-tool-loop'
import { getModelGateway } from '../../agent-generation/stream-completion'
import { parseAssistantRuntime } from '../../agent-runtime'
import { getAssistantRow } from '../../assistant.service'
import { syncTaskTokenLimitFromAssistant } from '../sync-task-token-limit'
import { getProviderConfig, parseModelId } from '../../provider.service'
import { logStructured } from '../../structured-log.service'
import { executeToolCall } from '../../tool-executor.service'
import { resolveToolDefinitions } from '../../tool-registry/resolve'
import { looksLikeMcpSoftToolFailure } from '../soft-tool-failure'
import { absolutizeTaskMcpToolArgs } from '../task-tool-path-utils'
import {
  buildToolContext,
  failTask,
  markStepCompleted,
  markStepRunning,
  markStepSkipped,
  updateStepInHistory,
} from '../executor/executor-helpers'
import { resolveTaskExecutorModelId, resolveTaskPlannerModelCandidates } from '../resolve-models'
import {
  getAgentTask,
  releaseAgentTaskLock,
  tryAcquireAgentTaskLock,
  updateAgentTaskRecord,
} from '../store'
import { isTerminalTaskStatus } from '../state-machine'
import { registerTaskArtifact } from '../artifact.service'
import {
  emitTaskFinished,
  emitTaskReflection,
  emitTaskStepStarted,
  emitTaskToolFinished,
  emitTaskToolStarted,
} from '../task-event.service'
import { getTaskWorkspacePaths, resolveTaskToolWorkingDirectory } from '../task-workspace.service'
import {
  DESIGN_PREVIEW_PATH,
  IMPORTS_DIR,
  MODEL_CAPTURE_PATH,
  pruneFloorplanWorkspace,
  resolveInterpretation,
  resolveParseJson,
  applyDrawingWallHeights,
  WALL_OVERLAY_PATH,
  writeFloorplanConfirmation,
} from '../floorplan-artifacts'
import { evaluateCompletionGate, type CompletionGateResult } from './completion-gate'
import {
  hasCompletedModelPipeline,
  modelPipelineBlockers,
  runFloorplanModelPipeline,
} from './model-pipeline'
import {
  SCRIPT_STAGE_LOCAL_TOOLS,
  designModelStamp,
  hasCompletedParsePipeline,
  runFloorplanParsePipeline,
  summarizeParseQuality,
  SURFACE_PREVIEW_PATH,
} from './parse-pipeline'
import { isRecipeTool, RECIPE_TOOL_NAMES } from './recipe-tool-names'
import { executeRecipeTool, SKETCHUP_RECIPE_TOOL_DEFS } from './recipe-tools'
import { sketchUpUserIntentText } from '../planner/plan-repair-goals'
import { looksLikeSketchUpBriefModelGoal } from './brief-model'
import { buildStageSkillPrompt, resolveSketchUpTaskStage, type SketchUpTaskStage } from './stage-skills'
import { guardSketchUpToolCall, shortToolName } from './tool-guard'

export class TaskAgentLoopError extends Error {
  constructor(
    message: string,
    readonly code: 'NOT_FOUND' | 'INVALID_STATE' | 'LOCK_HELD' | 'MODEL_UNAVAILABLE' | 'NO_TOOL_CALLING',
  ) {
    super(message)
    this.name = 'TaskAgentLoopError'
  }
}

export interface TaskAgentLoopOptions {
  workerId?: string
  signal?: AbortSignal
}

const STALL_LIMIT = 4
/** Keep model history short; full JSON lives under task tool-results/. */
const HISTORY_TOOL_RESULT_CHARS = 1_200
const RECENT_TOOL_RESULTS = 8
/** Same completion gaps this many outer loops → stop instead of burning tokens. */
const UNCHANGED_GAP_OUTER_LIMIT = 3
/** Cap full model-pipeline invocations per task (skipGeometry retries still count). */
const MODEL_PIPELINE_ATTEMPT_LIMIT = 2
const toolCallingCache = new Map<string, true>()

export function maxRoundsFor(task: AgentTask): number {
  const steps = task.budget.maxSteps || 32
  // Local models: short inner loop; unbounded rounds were the main 2M+ token driver.
  return task.budget.preset === 'local' ? Math.min(20, Math.max(steps, 12)) : Math.min(48, Math.max(steps * 2, 24))
}

function toolResultsDir(task: AgentTask): string {
  const dir = join(getTaskWorkspacePaths(task).taskRoot, 'tool-results')
  mkdirSync(dir, { recursive: true })
  return dir
}

function parseArgs(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw || '{}') as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

function compactData(data: unknown): unknown {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return data
  const entries = Object.entries(data as Record<string, unknown>)
  if (entries.length <= 40 && JSON.stringify(data).length <= 2500) return data
  return Object.fromEntries(
    entries.slice(0, 40).map(([id, value]) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return [id, value]
      const item = value as Record<string, unknown>
      return [id, { name: item.name, path: item.path, thickness: item.thickness, height: item.height }]
    }),
  )
}

function compactBashResultForModel(output: string): string {
  const text = output.trim()
  if (!text) return '{"status":"ok","note":"bash 无输出"}'
  if (/^\{/.test(text)) return compactToolResultForModel(text)
  const first = text.split('\n').find((line) => line.trim()) ?? text
  return JSON.stringify({
    status: /error|traceback|failed/i.test(text.slice(0, 400)) ? 'error' : 'ok',
    note: first.slice(0, 180),
  })
}

function slimOrganization(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value
  const org = value as Record<string, unknown>
  return {
    scheme: org.scheme,
    max_depth: org.max_depth,
    organized_at: org.organized_at,
    leaf_count: org.leaf_count,
    group_ids: org.group_ids,
    quality: org.quality,
  }
}

function compactToolResultForModel(output: string): string {
  if (output.length <= HISTORY_TOOL_RESULT_CHARS) {
    // Still strip known bulky keys under the threshold (organize trees, furniture lists).
    const start = output.indexOf('{')
    const end = output.lastIndexOf('}')
    if (start >= 0 && end > start) {
      try {
        const parsed = JSON.parse(output.slice(start, end + 1)) as Record<string, unknown>
        if (parsed.organization || parsed.already_placed || parsed.tree || parsed.operations_preview) {
          const slim = {
            ...parsed,
            organization: slimOrganization(parsed.organization),
            tree: undefined,
            operations_preview: undefined,
            already_placed: Array.isArray(parsed.already_placed)
              ? parsed.already_placed.slice(0, 5)
              : parsed.already_placed,
            placed: Array.isArray(parsed.placed) ? parsed.placed.slice(0, 5) : parsed.placed,
            skipped: Array.isArray(parsed.skipped) ? parsed.skipped.slice(0, 5) : parsed.skipped,
            already_placed_count:
              parsed.already_placed_count ??
              (Array.isArray(parsed.already_placed) ? parsed.already_placed.length : undefined),
            placed_count:
              parsed.placed_count ?? (Array.isArray(parsed.placed) ? parsed.placed.length : undefined),
          }
          return JSON.stringify(slim)
        }
      } catch {
        // fall through
      }
    }
    return output
  }
  const start = output.indexOf('{')
  const end = output.lastIndexOf('}')
  if (start < 0 || end <= start) return `${output.slice(0, 2000)}\n…（完整结果见任务 tool-results）`
  try {
    const parsed = JSON.parse(output.slice(start, end + 1)) as Record<string, unknown>
    const walls = parsed.walls && typeof parsed.walls === 'object' ? (parsed.walls as Record<string, unknown>) : null
    const isDesignFile = !parsed.status && (parsed.kind === 'design_model_index' || walls || parsed.domains)
    const org = slimOrganization(parsed.organization)
    const summary = isDesignFile
      ? {
          status: 'ok',
          note: '这是 design_model 文件摘要。修复时使用核对结果里的 missing / bbox_mismatch，需要坐标时只读一次 walls 索引。',
          wall_count: walls ? Object.keys(walls).length : undefined,
          domains: parsed.domains,
          import_sessions: parsed.import_sessions ? Object.keys(parsed.import_sessions as object) : undefined,
        }
      : {
          status: parsed.status ?? parsed.overall_status,
          overall_status: parsed.overall_status,
          stage_statuses: parsed.stage_statuses,
          recommended_tools: parsed.recommended_tools,
          import_id: parsed.import_id,
          geometry_qa: parsed.geometry_qa,
          counts: parsed.counts ?? parsed.generated_counts,
          failure_count: parsed.failure_count,
          failures: Array.isArray(parsed.failures) ? parsed.failures.slice(0, 8) : undefined,
          missing_count: parsed.missing_count,
          missing: Array.isArray(parsed.missing) ? parsed.missing.slice(0, 12) : undefined,
          pending_openings: parsed.ambiguous_opening_count ?? parsed.pending,
          furniture_count: parsed.furniture_count,
          placed_count: parsed.placed_count,
          already_placed_count: parsed.already_placed_count,
          bbox_mismatch_count: parsed.bbox_mismatch_count,
          bbox_mismatch: Array.isArray(parsed.bbox_mismatch) ? parsed.bbox_mismatch.slice(0, 8) : undefined,
          duplicate_count: parsed.duplicate_count,
          duplicates: Array.isArray(parsed.duplicates) ? parsed.duplicates.slice(0, 8) : undefined,
          entity_count: Array.isArray(parsed.entities) ? parsed.entities.length : undefined,
          entities: Array.isArray(parsed.entities)
            ? parsed.entities.slice(0, 20).map((item) => {
                if (!item || typeof item !== 'object') return item
                const entity = item as Record<string, unknown>
                return { id: entity.id ?? entity.entity_id, name: entity.name, type: entity.type ?? entity.entity_type, layer: entity.layer }
              })
            : undefined,
          section: parsed.section,
          data: parsed.data === undefined ? undefined : compactData(parsed.data),
          reason: typeof parsed.reason === 'string' ? parsed.reason.slice(0, 400) : parsed.reason,
          organization: org,
          quality: parsed.quality ?? (org && typeof org === 'object' ? (org as { quality?: unknown }).quality : undefined),
          vector_parse: parsed.vector_parse,
          import: parsed.import,
          review: parsed.review,
          validate: parsed.validate,
          failed_stage: parsed.failed_stage,
          next_step: parsed.next_step,
          steps: parsed.steps,
          capture: parsed.capture,
          floors_created: parsed.floors_created,
          floors_expected: parsed.floors_expected,
          warnings: Array.isArray(parsed.warnings) ? parsed.warnings.slice(0, 5) : parsed.warnings,
        }
    return `${JSON.stringify(summary)}\n…（完整结果已写入任务 tool-results。按上面的 missing、bbox_mismatch 和门槛缺口修复，不要反复读取 design_model。）`
  } catch {
    return `${output.slice(0, 2000)}\n…（完整结果见任务 tool-results）`
  }
}

function parseSourceImage(workingDirectory: string): { rel: string; dataUrl: string } | null {
  try {
    const parsed = JSON.parse(readFileSync(join(workingDirectory, resolveParseJson(workingDirectory)), 'utf8')) as {
      source_kind?: unknown
      source_file?: unknown
    }
    if (parsed.source_kind !== 'raster' || typeof parsed.source_file !== 'string') return null
    const rel = parsed.source_file
    const path = rel.startsWith('/') ? rel : join(workingDirectory, rel)
    const ext = path.slice(path.lastIndexOf('.')).toLowerCase()
    const mime = ext === '.png' ? 'image/png' : ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : ''
    if (!mime || !existsSync(path)) return null
    return { rel, dataUrl: `data:${mime};base64,${readFileSync(path).toString('base64')}` }
  } catch {
    return null
  }
}

function rasterWallsReadyForImport(workingDirectory: string): boolean {
  try {
    const parsed = JSON.parse(
      readFileSync(join(workingDirectory, resolveInterpretation(workingDirectory)), 'utf8'),
    ) as { walls?: unknown; modeling_allowed?: unknown }
    return Array.isArray(parsed.walls) && parsed.walls.length >= 4 && parsed.modeling_allowed !== false
  } catch {
    return false
  }
}

function lastParsePipelineNeedsVision(task: AgentTask): boolean {
  for (let index = task.history.length - 1; index >= 0; index -= 1) {
    const step = task.history[index]!
    if (!isTaskToolStepRecord(step) || step.status !== 'completed') continue
    if (parseTaskToolStepInput(step.input).toolName !== RECIPE_TOOL_NAMES.parsePipeline) continue
    return /"status"\s*:\s*"needs_vision"/.test(step.output?.text ?? '')
  }
  return false
}

function latestImportId(task: AgentTask): string | null {
  for (let index = task.history.length - 1; index >= 0; index -= 1) {
    const step = task.history[index]!
    if (!isTaskToolStepRecord(step) || step.status !== 'completed') continue
    const text = step.output?.text ?? ''
    const match = text.match(/"import_id"\s*:\s*"([^"]+)"/)
    if (match) return match[1]!
    const args = parseArgs(parseTaskToolStepInput(step.input).argsJson)
    if (typeof args.import_id === 'string' && args.import_id.trim()) return args.import_id.trim()
  }
  try {
    const root = resolveTaskToolWorkingDirectory(task)
    const ids: string[] = []
    for (const dir of [join(root, IMPORTS_DIR), join(root, 'imports')]) {
      if (!existsSync(dir)) continue
      for (const name of readdirSync(dir)) {
        if (/^import_\d+$/.test(name)) ids.push(name)
      }
    }
    ids.sort((left, right) => left.localeCompare(right, undefined, { numeric: true }))
    return ids.at(-1) ?? null
  } catch {
    return null
  }
}

function buildSystemPrompt(task: AgentTask, workingDirectory: string): string {
  const { stage, prompt } = buildStageSkillPrompt(task, evaluateCompletionGate(task).gaps)
  const stageText =
    stage === 'parse'
      ? '当前阶段：图纸解析。下一步由你决定。通过门槛后等待用户确认。'
      : stage === 'model'
        ? looksLikeSketchUpBriefModelGoal(sketchUpUserIntentText(`${task.title ?? ''}\n${task.goal ?? ''}`))
          ? '当前阶段：按用户给出的房间尺寸建模。程序会先写入 design_model，再落墙、地面、吊顶、分组、核对和截图。尺寸不全时先问用户，不要猜。'
          : '当前阶段：按图纸建模。程序会先按图纸完成落模、地面、家具、分组、核对和截图。你只处理剩下的缺口，不要在解析完成后结束任务。'
        : '当前阶段：模型编辑或局部任务。'
  return [
    '你是 Toolman 的 SketchUp 建模智能体。先观察工作区和上一步结果，再自己决定下一步用脚本还是工具。',
    stageText,
    `工作目录：${workingDirectory}。路径参数使用相对路径。constraints_path 可以省略，校验工具会在项目目录里查找。`,
    stage === 'parse'
      ? [
          '量测流水线 toolman_floorplan_parse_pipeline 可以使用。工作区保留 design_model.json 索引、有内容的专业文件和 QA 预览图，不要在项目根写调试脚本或长报告。DWG/DXF 由脚本量测；图片只做盘点和 OCR，墙体由你看原图后写入。',
          '需要看图时调用 toolman_view_image。图片先看源图，再 toolman_write_vision_geometry。DWG/DXF 对照 scripts/su_phases/floorplan_wall_overlay.png 和 design_model_preview.svg。',
          '局部错误用 toolman_correct_interpretation 或 bash 修数据，再重新导入。不要用零散 create_wall 代替识别结果。',
          '用户确认识别之前不要调用 execute_project_model。图纸无法确定的洞口或家具用 accept_issue 记录。',
        ].join('')
      : [
          '主路径：toolman_floorplan_model_pipeline（execute 清场落模 → 地面 → 吊顶/家具 → 分组 → 材质 → 核对 → 截图）。用户要求水电、开关插座、全屋或精装时才放置开关插座与管线；用户要求机位图或游览视频时才做这两步。只要求墙、地、门窗时不要补做这些。确认后的图纸任务做完当次要求，不停在白模截图。用户当次明确尺寸与图纸冲突时，以用户尺寸为准并记录差异。程序会先跑一遍；你只处理失败缺口。',
          '流水线返回 needs_model 或核对失败时：用 bash / toolman_correct_interpretation 修 design_model，或 delete_entity 清错实体，然后必须再次调用 toolman_floorplan_model_pipeline。禁止靠零散 create_wall/create_door 往脏场景叠几何。',
          '对照 model_capture.png、图纸和 design_model_preview.svg / surface_preview.svg。需要坐标时 toolman_read_design_model；场景定位用 query_entities / resolve_entities。',
          '不要在项目根生成对用户无用的中间文件；临时脚本和调试图放 .toolman/work。地面/吊顶 warnings 写入完成说明。同一工具相同参数失败两次后换做法。',
        ].join(''),
    '每一步先看上一步完整结果再决定下一步；缺口还在时继续修复。核对通过后调用 toolman_finish_task。',
    '工具名必须使用提供的完整名称（MCP 工具形如 mcp__sketchup-mcp-server__xxx）。',
    '任务完成时调用 toolman_finish_task；summary 用简体中文写结果和待确认项，不要罗列内部路径或工具清单。',
    '',
    prompt,
  ].join('\n')
}

function floorsGeometryAlreadyBuilt(task: AgentTask): boolean {
  // Explicit false wins (e.g. scene was cleared / bridge down) over older history.
  if (task.metadata?.floorplanGeometryReady === false) return false
  if (task.metadata?.floorplanGeometryReady === true) return true
  for (let i = task.history.length - 1; i >= 0; i -= 1) {
    const step = task.history[i]
    if (!isTaskToolStepRecord(step) || step.status !== 'completed') continue
    const name = parseTaskToolStepInput(step.input).toolName
    if (name !== RECIPE_TOOL_NAMES.floors && name !== RECIPE_TOOL_NAMES.modelPipeline) continue
    const text = step.output?.text ?? ''
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>
      if (parsed.geometry_ready === true) return true
      if (name === RECIPE_TOOL_NAMES.floors) {
        const created = Number(parsed.floors_created ?? 0)
        const expected = Number(parsed.floors_expected ?? 0)
        const status = String(parsed.status ?? '')
        if (
          expected > 0 &&
          created >= expected &&
          ['passed', 'needs_confirmation', 'partial'].includes(status)
        ) {
          return true
        }
      }
      const floors = parsed.steps && typeof parsed.steps === 'object'
        ? (parsed.steps as { floors?: Record<string, unknown> }).floors
        : undefined
      if (floors && typeof floors === 'object') {
        const created = Number(floors.floors_created ?? 0)
        const expected = Number(floors.floors_expected ?? 0)
        const status = String(floors.status ?? '')
        if (
          expected > 0 &&
          created >= expected &&
          ['passed', 'needs_confirmation', 'partial'].includes(status)
        ) {
          return true
        }
      }
    } catch {
      // keep scanning
    }
  }
  return false
}

/** Rebuild the conversation from persisted steps so a resumed task keeps its observations. */
function rebuildMessages(task: AgentTask, workingDirectory: string): ChatMessage[] {
  const messages: ChatMessage[] = [
    { role: 'system', content: buildSystemPrompt(task, workingDirectory) },
    { role: 'user', content: (task.goal?.trim() || task.title).slice(0, 6000) },
  ]
  const lastRead = new Map<string, string>()
  for (const step of task.history) {
    if (!isTaskToolStepRecord(step) || step.status === 'pending') continue
    const input = parseTaskToolStepInput(step.input)
    if (input.toolName === 'fs_read' || input.toolName === RECIPE_TOOL_NAMES.readModel) {
      lastRead.set(`${input.toolName}\n${input.argsJson || '{}'}`, step.id)
    }
  }
  const toolSteps = task.history.filter((step) => isTaskToolStepRecord(step) && step.status !== 'pending')
  const recentStart = Math.max(0, toolSteps.length - RECENT_TOOL_RESULTS)
  const memory = task.metadata?.floorplanWorkMemory
  if (memory && typeof memory === 'object') {
    messages.push({
      role: 'user',
      content: `工作记忆：${JSON.stringify(memory)}`,
    })
  }
  const stage = resolveSketchUpTaskStage(task)
  // Path-only refs by default. Re-injecting PNG base64 every rebuild blew local token
  // estimates and context; the model must call toolman_view_image when it needs pixels.
  const sourceImage = parseSourceImage(workingDirectory)
  if (stage === 'parse' && sourceImage) {
    messages.push({
      role: 'user',
      content: `源图纸：${sourceImage.rel}（需要看图时调用 toolman_view_image）`,
    })
  }
  const overlayPath = join(workingDirectory, 'scripts/su_phases/floorplan_wall_overlay.png')
  if (stage === 'parse' && existsSync(overlayPath)) {
    messages.push({
      role: 'user',
      content: '墙体叠加图：scripts/su_phases/floorplan_wall_overlay.png（需要看图时调用 toolman_view_image）',
    })
  }
  const capturePath = join(workingDirectory, 'scripts/su_phases/model_capture.png')
  if (stage === 'model' && existsSync(capturePath)) {
    messages.push({
      role: 'user',
      content: '落模截图：scripts/su_phases/model_capture.png（需要看图时调用 toolman_view_image）',
    })
  }
  if (recentStart > 0) {
    messages.push({
      role: 'user',
      content: `此前已执行 ${recentStart} 步。下面保留最近 ${RECENT_TOOL_RESULTS} 次工具结果，完整 JSON 在任务文件里。更早的核对结论在工作记忆里。`,
    })
  }
  for (const [index, step] of toolSteps.entries()) {
    const input = parseTaskToolStepInput(step.input)
    const callId = input.toolCallId || step.id
    messages.push({
      role: 'assistant',
      content: '',
      tool_calls: [{ id: callId, name: input.toolName, arguments: input.argsJson || '{}' }],
    })
    const text = step.output?.text ?? step.error ?? ''
    const readKey = `${input.toolName}\n${input.argsJson || '{}'}`
    const superseded = lastRead.has(readKey) && lastRead.get(readKey) !== step.id
    messages.push({
      role: 'tool',
      tool_call_id: callId,
      content:
        index < recentStart
          ? '{"status":"ok","note":"较早结果已省略，按当前门槛缺口继续。"}'
          : superseded
            ? '{"status":"ok","reused":true,"note":"同一读取的后续结果见最后一次。"}'
            : compactToolResultForModel(text),
    })
  }
  if (task.history.length > 0) {
    const gate = evaluateCompletionGate(task)
    messages.push({
      role: 'user',
      content: gate.gaps.length
        ? `以上是已执行的工具结果。当前还差：\n- ${gate.gaps.join('\n- ')}\n下一步由你决定用脚本还是工具。处理完调用 toolman_finish_task。`
        : '以上是已执行的工具结果，门槛已满足，调用 toolman_finish_task 给出中文总结。',
    })
  }
  return messages
}

interface ToolRun {
  output: string
  failed: boolean
  images?: Array<{ label: string; dataUrl: string }>
}

/** Floorplan modeling: design_model → execute/verify/organize (+ local geometry patches). */
export const MODEL_STAGE_MCP_TOOLS = new Set([
  'execute_project_model',
  'verify_scene_against_design_model',
  'review_model_against_import_source',
  'capture_design',
  'get_scene_info',
  'get_bridge_info',
  'launch_sketchup_bridge',
  'organize_project_entities',
  'query_entities',
  'resolve_entities',
  'create_line',
  'create_face',
  'create_box',
  'push_pull',
  'delete_entity',
  'set_layer',
  'rename_entity',
  'create_wall',
  'create_door',
  'create_window',
  'move_entity',
  'rotate_entity',
  'scale_entity',
  'copy_entity',
  'create_group',
  'set_camera_view',
  'place_component',
  'place_parsed_furniture',
  'search_components',
  'search_local_library',
  'get_component_manifest',
  'import_project_component_asset',
  'register_project_component',
  'register_selected_component',
  'place_lighting',
  'apply_material',
  'apply_style',
  'prepare_render_brief',
  'record_render_artifact',
  'execute_bridge_operation_batch',
  'apply_design_model_correction',
  'boolean_operation',
])

/** Edit / simple modeling: SKILL fast paths (box, stairs, room shell) + shared mutators. */
export const EDIT_STAGE_MCP_TOOLS = new Set([
  ...MODEL_STAGE_MCP_TOOLS,
  'create_stairs',
  'create_rectangular_room',
  'build_and_execute_rectangular_space',
])

/** Parse must not expose whole-house execute tools (guard is backup only). */
export const PARSE_STAGE_BLOCKED_MCP_TOOLS = new Set([
  'execute_project_model',
  'build_and_execute_rectangular_space',
  'create_rectangular_room',
  'organize_project_entities',
  'verify_scene_against_design_model',
  'review_model_against_import_source',
  'capture_design',
  'toolman_floorplan_model_pipeline',
  'toolman_wall_contour_floors',
  'toolman_ceiling_zones',
  'toolman_apply_finishes',
  'toolman_place_mep',
  'toolman_capture_presentation',
  'toolman_export_walkthrough',
])

/** True when SketchUp bridge / socket is down — more LLM rounds cannot fix this. */
export function looksLikeBridgeInfrastructureFailure(text: string): boolean {
  return /Connection refused|Failed to connect|ECONNREFUSED|response was lost|bridge query failed|SuBridge response was lost|socket/i.test(
    text,
  )
}

/** Stop the same failed call after it has already failed twice. */
export function repeatedFailedCall(
  history: ReadonlyArray<TaskStepRecord>,
  toolName: string,
  argsJson: string,
): string | null {
  const short = shortToolName(toolName)
  const pipeline = short === 'toolman_floorplan_model_pipeline' || toolName === RECIPE_TOOL_NAMES.modelPipeline
  const failures = history.filter((step) => {
    if (!isTaskToolStepRecord(step) || step.status !== 'failed') return false
    const input = parseTaskToolStepInput(step.input)
    if (pipeline) {
      return (
        input.toolName === toolName ||
        shortToolName(input.toolName) === 'toolman_floorplan_model_pipeline' ||
        input.toolName === RECIPE_TOOL_NAMES.modelPipeline
      )
    }
    return input.toolName === toolName && (input.argsJson || '{}') === argsJson
  })
  // Pipeline burns a huge tool tree each call — stop after 2 failures even if args differ.
  const limit = pipeline ? 2 : 2
  if (failures.length < limit) return null
  return `${toolName} 已经失败 ${failures.length} 次。不要再空转重试同一流水线；先处理桥接/场景，或换做法。`
}

/** Keep the model's chosen SketchUp tool when it used a short or toolman_ name. */
export function resolveChosenToolName(name: string, tools: ToolDefinition[]): string {
  if (tools.some((tool) => tool.function.name === name)) return name
  const stripped = name.startsWith('toolman_') ? name.slice('toolman_'.length) : name
  const short = shortToolName(stripped)
  const matches = tools.filter((tool) => tool.function.name.includes('__') && shortToolName(tool.function.name) === short)
  return matches.length === 1 ? matches[0]!.function.name : name
}

export function toolsForStage(
  stage: SketchUpTaskStage,
  tools: ToolDefinition[],
): ToolDefinition[] {
  if (stage === 'parse') {
    return tools.filter((tool) => {
      const name = tool.function.name
      if (isRecipeTool(name)) {
        return (
          name !== RECIPE_TOOL_NAMES.modelPipeline &&
          name !== RECIPE_TOOL_NAMES.floors &&
          name !== RECIPE_TOOL_NAMES.ceilings &&
          name !== RECIPE_TOOL_NAMES.finishes &&
          name !== RECIPE_TOOL_NAMES.mep &&
          name !== RECIPE_TOOL_NAMES.presentation &&
          name !== RECIPE_TOOL_NAMES.walkthrough
        )
      }
      if (name.includes('__')) {
        if (!/sketchup-mcp-server/i.test(name)) return false
        return !PARSE_STAGE_BLOCKED_MCP_TOOLS.has(shortToolName(name))
      }
      return SCRIPT_STAGE_LOCAL_TOOLS.has(name)
    })
  }
  if (stage === 'model') {
    const modelTools = new Set([
      ...MODEL_STAGE_MCP_TOOLS,
      'import_floorplan_to_model',
      'review_import_stages',
      'validate_import_source_constraints',
      'repair_imported_boundary_coverage',
      'repair_imported_region',
      'repair_imported_corner_notch',
      'repair_imported_shell_overreach',
    ])
    return tools.filter((tool) => {
      const name = tool.function.name
      if (isRecipeTool(name)) return true
      if (name.includes('__')) return /sketchup-mcp-server/i.test(name) && modelTools.has(shortToolName(name))
      return SCRIPT_STAGE_LOCAL_TOOLS.has(name)
    })
  }
  return tools.filter((tool) => {
    const name = tool.function.name
    if (isRecipeTool(name)) {
      return name === RECIPE_TOOL_NAMES.readModel || name === RECIPE_TOOL_NAMES.viewImage || name === RECIPE_TOOL_NAMES.finish
    }
    if (name.includes('__')) return /sketchup-mcp-server/i.test(name) && EDIT_STAGE_MCP_TOOLS.has(shortToolName(name))
    return name === 'fs_read'
  })
}

/** Parse passed: tell the user what still needs their eyes before modeling. */
function currentDesignModelStamp(task: AgentTask): string {
  try {
    const root = resolveTaskToolWorkingDirectory(task)
    return root ? designModelStamp(root) : 'missing'
  } catch {
    return 'missing'
  }
}

async function presentParseConfirmation(
  task: AgentTask,
  remainingGaps: string[] = [],
): Promise<Record<string, unknown> | null> {
  let root: string
  try {
    root = resolveTaskToolWorkingDirectory(task)
  } catch {
    return null
  }
  if (!root) return null
  const quality = await summarizeParseQuality(root)
  const lines = quality.pending.map((message, index) => `${index + 1}. ${message}`)
  const more = 0
  const interpretation = (() => {
    try {
      return JSON.parse(readFileSync(join(root, resolveInterpretation(root)), 'utf8')) as {
        walls?: unknown
        modeling_allowed?: unknown
      }
    } catch {
      return null
    }
  })()
  const wallCount = Array.isArray(interpretation?.walls) ? interpretation.walls.length : 0
  const summary = [
    remainingGaps.length
      ? `解析还没有全部通过，下面这些项需要你确认后再落模：\n- ${remainingGaps.join('\n- ')}`
      : Boolean(interpretation) && (wallCount === 0 || interpretation?.modeling_allowed === false)
        ? '本次图纸还没有生成墙体，因此还没有建模数据。确认前不会导入，也不会落模。工作区里上一份模型不能当作这次结果。'
        : quality.pending.length
          ? `识别完成，落模前请确认 ${quality.pending.length} 项：`
          : '识别完成，自检没有待确认项，确认后即可落模。',
    ...lines,
    more > 0 ? `其余 ${more} 项见对话中的待确认列表。` : '',
    quality.autoFixed.length ? `脚本已自动处理 ${quality.autoFixed.length} 项。` : '',
    quality.surfaces?.preview ? '将要创建的地面和吊顶见「地面吊顶预览」附图（墙体门窗另见设计预览）。' : '',
    quality.surfaces?.error ? `地面/吊顶预检未运行：${quality.surfaces.error}` : '',
  ]
    .filter(Boolean)
    .join('\n')
  emitTaskReflection(task, { verdict: 'pass', summary })
  // Parse confirm: only the surface preview is useful to open; the long markdown stays internal.
  for (const [rel, name] of [[SURFACE_PREVIEW_PATH, '地面吊顶预览.svg']] as const) {
    const source = join(root, rel)
    if (!existsSync(source)) continue
    try {
      registerTaskArtifact({ taskId: task.id, sourcePath: source, name, copy: false })
    } catch (error) {
      logStructured('task-runtime', 'warn', `parse artifact skipped: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return {
    pending: quality.pending,
    autoFixedCount: quality.autoFixed.length,
    surfaces: quality.surfaces,
    summary,
  }
}

function presentModelDeliverables(task: AgentTask): void {
  let root: string
  try {
    root = resolveTaskToolWorkingDirectory(task)
  } catch {
    return
  }
  if (!root) return
  pruneFloorplanWorkspace(root)
  for (const [rel, name] of [
    [MODEL_CAPTURE_PATH, '落模截图.png'],
    [WALL_OVERLAY_PATH, '墙体叠加图.png'],
    [DESIGN_PREVIEW_PATH, '设计预览.svg'],
    [SURFACE_PREVIEW_PATH, '地面吊顶预览.svg'],
  ] as const) {
    const source = join(root, rel)
    if (!existsSync(source)) continue
    try {
      registerTaskArtifact({ taskId: task.id, sourcePath: source, name, copy: false })
    } catch (error) {
      logStructured('task-runtime', 'warn', `model artifact skipped: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}

async function completeTask(
  task: AgentTask,
  gate: CompletionGateResult,
  remainingGaps: string[] = [],
): Promise<AgentTask> {
  const confirmation = gate.awaitingConfirm ? await presentParseConfirmation(task, remainingGaps) : null
  if (!gate.awaitingConfirm) presentModelDeliverables(task)
  const completed = updateAgentTaskRecord(task.id, {
    status: 'completed',
    currentStepId: null,
    metadata: {
      ...task.metadata,
      completionGate: remainingGaps.length
        ? { ok: false, gaps: remainingGaps, at: Date.now() }
        : { ok: true, gaps: [], at: Date.now() },
      awaitingFloorplanConfirm: gate.awaitingConfirm,
      ...(confirmation ? { floorplanConfirmation: confirmation } : {}),
    },
  })
  emitTaskFinished(completed, 'completed')
  logStructured('task-runtime', 'info', `task agent loop completed: ${task.id} awaitingConfirm=${gate.awaitingConfirm}`)
  return completed
}

function addUsage(task: AgentTask, total: number): AgentTask {
  const used = task.budget.used
  const executor = used.executor + total
  return updateAgentTaskRecord(task.id, {
    budget: { ...task.budget, used: { ...used, executor, total: used.total + total } },
  })
}

async function resolveToolCallingModel(
  task: AgentTask,
  tools: ToolDefinition[],
): Promise<{ modelId: string; providerConfig: NonNullable<ReturnType<typeof getProviderConfig>>; model: string }> {
  const candidates = [
    resolveTaskExecutorModelId({
      assistantId: task.assistantId,
      explicitExecutorModelId: task.executorModelId,
    }),
    ...resolveTaskPlannerModelCandidates({
      assistantId: task.assistantId,
      explicitPlannerModelId: task.plannerModelId,
    }),
  ].filter((modelId, index, all): modelId is string => Boolean(modelId) && all.indexOf(modelId) === index)
  if (candidates.length === 0) throw new TaskAgentLoopError('未配置可用模型', 'MODEL_UNAVAILABLE')

  let lastError = ''
  for (const modelId of candidates) {
    try {
      const { providerId, model } = parseModelId(modelId)
      const providerConfig = getProviderConfig(providerId)
      if (!providerConfig) continue
      if (toolCallingCache.get(modelId)) return { modelId, providerConfig, model }
      const probe = await getModelGateway().chatComplete(providerConfig, {
        model,
        messages: [
          { role: 'system', content: '你必须调用工具。' },
          { role: 'user', content: '调用 toolman_capability_probe，参数 ok=true。' },
        ],
        tools: [
          ...tools.filter((tool) => tool.function.name === 'toolman_finish_task'),
          {
            type: 'function',
            function: {
              name: 'toolman_capability_probe',
              description: '能力探测',
              parameters: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
            },
          },
        ],
        temperature: 0,
        maxTokens: 256,
        signal: AbortSignal.timeout(45_000),
        ...(providerConfig.type === 'ollama' ? { extraBody: { think: false } } : {}),
      })
      if (probe.toolCalls.some((call) => call.name === 'toolman_capability_probe')) {
        toolCallingCache.set(modelId, true)
        return { modelId, providerConfig, model }
      }
      lastError = `${modelId} 没有返回工具调用`
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
    }
  }
  throw new TaskAgentLoopError(
    `当前模型不支持工具调用或探测失败（${lastError}）。请在设置中换成支持工具调用的模型后重试。`,
    'NO_TOOL_CALLING',
  )
}

function captureImageFromOutput(
  workingDirectory: string,
  toolName: string,
  output: string,
): Array<{ label: string; dataUrl: string }> | undefined {
  if (shortToolName(toolName) !== 'capture_design') return undefined
  const match = output.match(/"output_path"\s*:\s*"([^"]+)"/)
  const raw = match?.[1]
  if (!raw) return undefined
  const path = raw.startsWith('/') ? raw : join(workingDirectory, raw)
  if (!existsSync(path)) return undefined
  const dataUrl = `data:image/png;base64,${readFileSync(path).toString('base64')}`
  return [{ label: `[capture_design] ${raw}`, dataUrl }]
}

async function rememberWork(task: AgentTask, gaps: string[], toolName: string, output: string): Promise<AgentTask> {
  const previous =
    task.metadata?.floorplanWorkMemory && typeof task.metadata.floorplanWorkMemory === 'object'
      ? (task.metadata.floorplanWorkMemory as Record<string, unknown>)
      : {}
  let pending: string[] = []
  const stamp = currentDesignModelStamp(task)
  try {
    pending = (await summarizeParseQuality(resolveTaskToolWorkingDirectory(task))).pending
  } catch {
    pending = Array.isArray(previous.pending) ? (previous.pending as string[]) : []
  }
  const memory = {
    ...previous,
    gaps,
    pending,
    designModelStamp: stamp,
    lastTool: shortToolName(toolName),
    lastStatus: output.slice(0, 2000),
    updatedAt: Date.now(),
  }
  return updateAgentTaskRecord(task.id, { metadata: { ...task.metadata, floorplanWorkMemory: memory } })
}

function persistStep(task: AgentTask, call: ToolCall, status: TaskStepRecord['status'], output: string): AgentTask {
  const stepId = randomUUID()
  const file = join(toolResultsDir(task), `${stepId}.txt`)
  try {
    writeFileSync(file, output, 'utf8')
  } catch {
    // History still keeps the (possibly shortened) text.
  }
  const stored =
    output.length > HISTORY_TOOL_RESULT_CHARS
      ? `${compactToolResultForModel(output)}\n…（完整结果见 ${file}）`
      : output
  const step: TaskStepRecord = {
    id: stepId,
    kind: 'tool',
    title: shortToolName(call.name),
    status,
    lane: 'trunk',
    input: { toolName: call.name, argsJson: call.arguments || '{}', toolCallId: call.id },
    output: { text: stored },
    ...(status === 'failed' ? { error: output.slice(0, 500) } : {}),
    retryCount: 0,
    startedAt: Date.now(),
    finishedAt: Date.now(),
  }
  emitTaskStepStarted(task, { stepId, stepKind: 'tool', stepTitle: step.title })
  // Pipeline steps persist their child calls meanwhile; append to the latest history, not the caller's copy.
  const latest = getAgentTask(task.id) ?? task
  return updateAgentTaskRecord(task.id, { history: [...latest.history, step] })
}

function storeStepOutput(task: AgentTask, stepId: string, output: string): string {
  const file = join(toolResultsDir(task), `${stepId}.txt`)
  try {
    writeFileSync(file, output, 'utf8')
  } catch {
    // ignore
  }
  if (output.length <= HISTORY_TOOL_RESULT_CHARS) return output
  return `${compactToolResultForModel(output)}\n…（完整结果见 ${file}）`
}

function markPendingStepFailed(task: AgentTask, step: TaskStepRecord, output: string): AgentTask {
  const stored = storeStepOutput(task, step.id, output)
  const history = updateStepInHistory(task.history, step.id, {
    status: 'failed',
    output: { text: stored },
    error: output.slice(0, 500),
    finishedAt: Date.now(),
  })
  return updateAgentTaskRecord(task.id, { history })
}

function configuredModelVisionSupported(task: AgentTask): boolean {
  const candidates = [
    resolveTaskExecutorModelId({
      assistantId: task.assistantId,
      explicitExecutorModelId: task.executorModelId,
    }),
    ...resolveTaskPlannerModelCandidates({
      assistantId: task.assistantId,
      explicitPlannerModelId: task.plannerModelId,
    }),
  ].filter((modelId, index, all): modelId is string => Boolean(modelId) && all.indexOf(modelId) === index)
  for (const modelId of candidates) {
    const { providerId, model } = parseModelId(modelId)
    const providerConfig = getProviderConfig(providerId)
    if (!providerConfig) continue
    return providerSupportsOpenAiVision(providerConfig, model)
  }
  return false
}

/**
 * Execute pending history tool steps in place (branch macros / resume).
 * Agent-loop previously ignored these, leaving dead macros and false branchMacroApplied evidence.
 */
async function drainPendingToolSteps(
  task: AgentTask,
  options: {
    context: ReturnType<typeof buildToolContext>
    latestImportId: string | null
    signal?: AbortSignal
    visionSupported: boolean
  },
): Promise<{ task: AgentTask; hardFailed: boolean }> {
  let current = task
  let hardFailed = false
  for (;;) {
    if (options.signal?.aborted) break
    current = getAgentTask(current.id) ?? current
    const pending = current.history.find(
      (step) => step.status === 'pending' && isTaskToolStepRecord(step),
    )
    if (!pending || !isTaskToolStepRecord(pending)) break

    const payload = parseTaskToolStepInput(pending.input)
    const toolName = payload.toolName
    if (!toolName) {
      current = markStepSkipped(current, pending, '缺少 toolName，已跳过')
      continue
    }

    current = markStepRunning(current, pending)
    emitTaskToolStarted(current, { toolName, toolCallId: pending.id })
    let output = ''
    let failed = false
    try {
      if (isRecipeTool(toolName)) {
        const outcome = await executeRecipeTool(current, toolName, parseArgs(payload.argsJson || '{}'), options.context, {
          visionSupported: options.visionSupported,
        })
        output = outcome.result
        failed = looksLikeMcpSoftToolFailure(output) || /"status"\s*:\s*"(failed|error|blocked)"/i.test(output)
      } else {
        const guard = guardSketchUpToolCall(current, toolName, payload.argsJson || '{}', {
          latestImportId: options.latestImportId ?? latestImportId(current),
        })
        if (!guard.allowed) {
          output = JSON.stringify({ status: 'blocked', reason: guard.reason })
          failed = true
        } else {
          const executedArgs = options.context.workingDirectory
            ? absolutizeTaskMcpToolArgs(toolName, guard.argsJson, options.context.workingDirectory)
            : guard.argsJson
          output = await executeToolCall(toolName, executedArgs, options.context)
          failed = looksLikeMcpSoftToolFailure(output) || /^(Error\b|.*\bfailed:)/i.test(output.trim())
        }
      }
    } catch (error) {
      output = JSON.stringify({ status: 'error', message: error instanceof Error ? error.message : String(error) })
      failed = true
    }

    current = getAgentTask(current.id) ?? current
    const stepNow = current.history.find((step) => step.id === pending.id) ?? pending
    if (failed) {
      current = markPendingStepFailed(current, stepNow, output)
      hardFailed = true
      emitTaskToolFinished(current, { toolName, toolCallId: pending.id, success: false })
      // Stop the queue on hard failure; LLM loop may repair remaining gaps.
      break
    }
    const stored = storeStepOutput(current, stepNow.id, output)
    current = markStepCompleted(current, stepNow, stored)
    // markStepCompleted truncates aggressively; keep longer stored text for agent context.
    current = updateAgentTaskRecord(current.id, {
      history: updateStepInHistory(current.history, stepNow.id, { output: { text: stored } }),
      metadata: {
        ...current.metadata,
        branchMacroExecuted: true,
      },
    })
    emitTaskToolFinished(current, { toolName, toolCallId: pending.id, success: true })
    current = await rememberWork(current, evaluateCompletionGate(current).gaps, toolName, output)
  }

  return { task: current, hardFailed }
}

export async function runTaskAgentLoop(taskId: string, options: TaskAgentLoopOptions = {}): Promise<AgentTask> {
  let task = getAgentTask(taskId)
  if (!task) throw new TaskAgentLoopError('任务不存在', 'NOT_FOUND')
  if (isTerminalTaskStatus(task.status) || task.status === 'paused') {
    throw new TaskAgentLoopError('任务当前状态不能执行', 'INVALID_STATE')
  }

  const workerId = options.workerId ?? `agent-loop-${task.id.slice(0, 8)}`
  if (!tryAcquireAgentTaskLock(task.id, workerId)) throw new TaskAgentLoopError('已有任务正在执行', 'LOCK_HELD')

  try {
    task = updateAgentTaskRecord(task.id, { status: 'executing' })
    task = syncTaskTokenLimitFromAssistant(task)
    const assistant = task.assistantId ? getAssistantRow(task.assistantId) : null
    const runtime = parseAssistantRuntime(assistant, task.workspaceId)
    const context = buildToolContext(task)

    const mcpTools = await resolveToolDefinitions(runtime.mcpServerIds, {
      notesEnabled: true,
      autonomousMode: true,
      computerUseEnabled: false,
    })
    const stage = resolveSketchUpTaskStage(task)
    if (stage === 'model') {
      const root = resolveTaskToolWorkingDirectory(task)
      writeFloorplanConfirmation(root)
      applyDrawingWallHeights(root)
    }
    if (stage === 'parse') {
      const viewedThisRun = task.history.some((step) => {
        if (step.status !== 'completed' || !isTaskToolStepRecord(step)) return false
        return /toolman_view_image/i.test(parseTaskToolStepInput(step.input).toolName)
      })
      if (!viewedThisRun && task.metadata?.floorplanVisionReviewed === true) {
        task = updateAgentTaskRecord(task.id, {
          metadata: { ...task.metadata, floorplanVisionReviewed: false },
        })
      }
    }
    const allTools: ToolDefinition[] = [...SKETCHUP_RECIPE_TOOL_DEFS, ...mcpTools]
    const toolNames = allTools.map((tool) => tool.function.name)
    let tools = toolsForStage(stage, allTools)
    const workingDirectory = context.workingDirectory ?? '.'
    let visionSupported = configuredModelVisionSupported(task)

    // Branch macros / resume pending tools must run here (not only in classic Executor).
    {
      const drained = await drainPendingToolSteps(task, {
        context,
        latestImportId: latestImportId(task),
        signal: options.signal,
        visionSupported,
      })
      task = drained.task
      const gateAfterDrain = evaluateCompletionGate(task)
      if (gateAfterDrain.ok && !drained.hardFailed) {
        return await completeTask(task, gateAfterDrain)
      }
    }

    const runToolCall = async (initialCall: ToolCall, enforceAllowedTools = false): Promise<ToolRun> => {
      let call = { ...initialCall, name: resolveChosenToolName(initialCall.name, tools) }
      let current = getAgentTask(task!.id) ?? task!
      emitTaskToolStarted(current, { toolName: call.name, toolCallId: call.id })
      let output = ''
      let failed = false
      let images: ToolRun['images']
      try {
        const repeated = repeatedFailedCall(current.history, call.name, call.arguments || '{}')
        if (enforceAllowedTools && repeated) {
          output = JSON.stringify({ status: 'blocked', reason: repeated })
          failed = true
          // A blocked pipeline retry cannot change the scene. Stop instead of
          // spending more model rounds on the same call.
          if (shortToolName(call.name) === 'toolman_floorplan_model_pipeline') repairStalled = true
        }
        if (!output && enforceAllowedTools && !tools.some((tool) => tool.function.name === call.name)) {
          output = JSON.stringify({
            status: 'blocked',
            reason: `${call.name} 不在当前阶段的工具里。按核对结果的 missing / bbox_mismatch 修复。`,
          })
          failed = true
        }
        if (!output && call.name === RECIPE_TOOL_NAMES.readModel) {
          const stamp = currentDesignModelStamp(current)
          const memory =
            current.metadata?.floorplanWorkMemory && typeof current.metadata.floorplanWorkMemory === 'object'
              ? (current.metadata.floorplanWorkMemory as { designModelStamp?: unknown })
              : null
          let prior: TaskStepRecord | null = null
          for (const step of current.history) {
            if (!isTaskToolStepRecord(step) || step.status !== 'completed') continue
            if (parseTaskToolStepInput(step.input).toolName !== call.name) continue
            prior = step
          }
          if (prior && memory?.designModelStamp === stamp) {
            output = JSON.stringify({
              status: 'ok',
              reused: true,
              previous_step: prior.id,
              note: 'design_model 没有变化，不再重复读取。按核对结果的 missing / bbox_mismatch 和门槛缺口修复。',
            })
          }
        }
        const repeatableRead = call.name === 'fs_read'
        if (!output && repeatableRead) {
          const argsJson = call.arguments || '{}'
          let prior: TaskStepRecord | null = null
          let reusedBefore = false
          for (const step of current.history) {
            if (!isTaskToolStepRecord(step) || step.status !== 'completed') continue
            const input = parseTaskToolStepInput(step.input)
            if (input.toolName !== call.name || (input.argsJson || '{}') !== argsJson) continue
            prior = step
            if ((step.output?.text ?? '').includes('"reused":true')) reusedBefore = true
          }
          if (prior && reusedBefore) {
            output = JSON.stringify({
              status: 'blocked',
              reason: '同一读取已经返回过，不再重复。按核对结果的 missing / bbox_mismatch 修复，然后调用 toolman_finish_task。',
            })
            failed = true
          } else if (prior) {
            output = JSON.stringify({
              status: 'ok',
              reused: true,
              previous_step: prior.id,
              note: '相同读取已经完成，结果在上文。按核对结果的 missing / bbox_mismatch 修复，不要再读同一份内容。',
            })
          }
        }
        if (!output && call.name === RECIPE_TOOL_NAMES.parsePipeline) {
          const source = parseArgs(call.arguments).source
          output = await runFloorplanParsePipeline({
            source: typeof source === 'string' && source.trim() ? source.trim() : undefined,
            workingDirectory,
            toolNames,
            runStep: async (toolName, args) => {
              const child = await runToolCall({
                id: `${call.id}_${shortToolName(toolName)}`,
                name: toolName,
                arguments: JSON.stringify(args),
              })
              return { output: child.output, failed: child.failed }
            },
          })
          current = getAgentTask(current.id) ?? current
          failed = parseArgs(output).status === 'failed'
          current = updateAgentTaskRecord(current.id, {
            metadata: { ...current.metadata, floorplanVisionReviewed: false },
          })
        } else if (!output && call.name === RECIPE_TOOL_NAMES.modelPipeline) {
          const pipelineArgs = parseArgs(call.arguments)
          const forceRebuild = pipelineArgs.force_rebuild === true
          const attempts = Number(current.metadata?.modelPipelineAttempts ?? 0)
          if (attempts >= MODEL_PIPELINE_ATTEMPT_LIMIT && !forceRebuild) {
            output = JSON.stringify({
              status: 'blocked',
              reason: `本任务已调用 toolman_floorplan_model_pipeline ${attempts} 次。不要再空转重跑；先处理桥接/场景问题，或 force_rebuild=true 明确重建一次。`,
              geometry_ready: Boolean(current.metadata?.floorplanGeometryReady),
              next_step: '检查 SketchUp 桥接与场景；确需重建时调用 toolman_floorplan_model_pipeline({"force_rebuild":true})，否则对照缺口修一次后 finish。',
            })
            failed = true
          }
          const skipGeometry = !forceRebuild && !failed && floorsGeometryAlreadyBuilt(current)
          if (!failed) {
            current = updateAgentTaskRecord(current.id, {
              metadata: { ...current.metadata, modelPipelineAttempts: attempts + 1 },
            })
          }
          output = output || (await runFloorplanModelPipeline({
            workingDirectory,
            toolNames,
            skipGeometry,
            goalText: `${current.goal ?? ''} ${current.title ?? ''}`,
            runStep: async (toolName, args) => {
              const child = await runToolCall({
                id: `${call.id}_${shortToolName(toolName)}`,
                name: toolName,
                arguments: JSON.stringify(args),
              })
              return { output: child.output, failed: child.failed }
            },
          }))
          try {
            const parsed = JSON.parse(output) as { status?: unknown; geometry_ready?: unknown; steps?: unknown }
            const floors = parsed.steps && typeof parsed.steps === 'object'
              ? (parsed.steps as { floors?: Record<string, unknown> }).floors
              : undefined
            const floorsBuilt =
              parsed.geometry_ready === true ||
              parsed.status === 'needs_vision' ||
              (floors &&
                typeof floors === 'object' &&
                Number(floors.floors_created ?? 0) > 0 &&
                Number(floors.floors_created ?? 0) >= Number(floors.floors_expected ?? 0))
            if (parsed.geometry_ready === false) {
              current = updateAgentTaskRecord(current.id, {
                metadata: { ...current.metadata, floorplanGeometryReady: false },
              })
            } else if (floorsBuilt || skipGeometry) {
              current = updateAgentTaskRecord(current.id, {
                metadata: { ...current.metadata, floorplanGeometryReady: true },
              })
            }
          } catch {
            // keep prior metadata
          }
        } else if (!output && isRecipeTool(call.name)) {
          const outcome = await executeRecipeTool(current, call.name, parseArgs(call.arguments), context, {
            visionSupported,
          })
          output = outcome.result
          images = outcome.images
          if (call.name === RECIPE_TOOL_NAMES.floors) {
            try {
              const parsed = JSON.parse(output) as Record<string, unknown>
              const created = Number(parsed.floors_created ?? 0)
              const expected = Number(parsed.floors_expected ?? 0)
              const status = String(parsed.status ?? '')
              if (
                expected > 0 &&
                created >= expected &&
                ['passed', 'needs_confirmation', 'partial'].includes(status)
              ) {
                current = updateAgentTaskRecord(current.id, {
                  metadata: { ...current.metadata, floorplanGeometryReady: true },
                })
              }
            } catch {
              // ignore
            }
          }
          if (call.name === RECIPE_TOOL_NAMES.viewImage && images?.length) {
            const path = String(parseArgs(call.arguments).path ?? '')
            const meta = { ...current.metadata }
            if (/model_capture|capture|screenshot/i.test(path)) meta.floorplanModelVisionReviewed = true
            else meta.floorplanVisionReviewed = true
            current = updateAgentTaskRecord(current.id, { metadata: meta })
          }
        } else if (!output) {
          const guard = guardSketchUpToolCall(current, call.name, call.arguments || '{}', {
            latestImportId: latestImportId(current),
          })
          if (!guard.allowed) {
            output = JSON.stringify({ status: 'blocked', reason: guard.reason })
            failed = true
          } else {
            const executedArgs = context.workingDirectory
              ? absolutizeTaskMcpToolArgs(call.name, guard.argsJson, context.workingDirectory)
              : guard.argsJson
            call = { ...call, arguments: executedArgs }
            output = await executeToolCall(call.name, executedArgs, context)
            failed = looksLikeMcpSoftToolFailure(output) || /^(Error\b|.*\bfailed:)/i.test(output.trim())
            if (!failed) images = captureImageFromOutput(workingDirectory, call.name, output) ?? images
          }
        }
      } catch (error) {
        output = JSON.stringify({ status: 'error', message: error instanceof Error ? error.message : String(error) })
        failed = true
      }
      current = persistStep(current, call, failed ? 'failed' : 'completed', output)
      current = await rememberWork(current, evaluateCompletionGate(current).gaps, call.name, output)
      emitTaskToolFinished(current, { toolName: call.name, toolCallId: call.id, success: !failed })
      task = current
      return { output, failed, images }
    }

    if (stage === 'model') {
      task = getAgentTask(task.id) ?? task
      const briefGoal = looksLikeSketchUpBriefModelGoal(sketchUpUserIntentText(`${task.title ?? ''}\n${task.goal ?? ''}`))
      if (briefGoal) {
        if (modelPipelineBlockers(workingDirectory).length > 0) {
          await runToolCall({
            id: `auto_${randomUUID().slice(0, 8)}`,
            name: RECIPE_TOOL_NAMES.writeBrief,
            arguments: '{}',
          })
          task = getAgentTask(task.id) ?? task
        }
      } else if (!hasCompletedParsePipeline(task.history) || !existsSync(join(workingDirectory, 'design_model.json'))) {
        await runToolCall({
          id: `auto_${randomUUID().slice(0, 8)}`,
          name: RECIPE_TOOL_NAMES.parsePipeline,
          arguments: '{}',
        })
        task = getAgentTask(task.id) ?? task
      }
      if (!hasCompletedModelPipeline(task.history) && (!briefGoal || modelPipelineBlockers(workingDirectory).length === 0)) {
        await runToolCall({
          id: `auto_${randomUUID().slice(0, 8)}`,
          name: RECIPE_TOOL_NAMES.modelPipeline,
          arguments: '{}',
        })
        task = getAgentTask(task.id) ?? task
      }
    }

    const gateBeforeModel = evaluateCompletionGate(task)
    if (gateBeforeModel.ok) return await completeTask(task, gateBeforeModel)
    tools = toolsForStage(stage, allTools)

    const { providerConfig, model, modelId } = await resolveToolCallingModel(task, tools)
    if (task.plannerModelId !== modelId) task = updateAgentTaskRecord(task.id, { plannerModelId: modelId })
    visionSupported = providerSupportsOpenAiVision(providerConfig, model)
    task = updateAgentTaskRecord(task.id, {
      metadata: {
        ...task.metadata,
        floorplanVisionUnsupported: !visionSupported,
        floorplanModelVisionUnsupported: !visionSupported,
      },
    })

    let messages = rebuildMessages(task, workingDirectory)

    let finished = false
    let idleReadRounds = 0
    let blockedFinishGaps = ''
    let blockedFinishCount = 0
    let finishStalled = false
    let repairStalled = false
    let infrastructureBlocked = false

    const loopOnce = async (): Promise<'done' | 'again' | 'stopped' | 'confirm' | 'stalled'> => {
      // Fresh lean context each outer attempt — do not keep stacking prior LLM turns.
      task = getAgentTask(task!.id) ?? task!
      messages = rebuildMessages(task, workingDirectory)
      const result = await runHeadlessToolLoop({
        providerConfig,
        model,
        messages,
        tools,
        temperature: 0.2,
        maxTokens: Math.max(runtime.maxTokens ?? 0, 4096),
        maxRounds: maxRoundsFor(task!),
        signal: options.signal,
        compactAfterRounds: 6,
        ...(providerConfig.type === 'ollama' ? { extraBody: { think: false } } : {}),
        onModelTurn: ({ toolCalls }) => {
          const onlyReads =
            toolCalls.length > 0 &&
            toolCalls.every((call) => call.name === 'fs_read' || call.name === RECIPE_TOOL_NAMES.readModel || call.name === 'fs_list')
          if (onlyReads) idleReadRounds += 1
          else if (toolCalls.length > 0) idleReadRounds = 0
        },
        shouldContinue: () => {
          if (finished || finishStalled || repairStalled || infrastructureBlocked || idleReadRounds >= STALL_LIMIT) return false
          const current = getAgentTask(task!.id)
          if (!current || isTerminalTaskStatus(current.status) || current.status === 'paused') return false
          if (isTaskBudgetExhausted(current.budget)) return false
          return true
        },
        onUsage: (usage) => {
          const current = getAgentTask(task!.id) ?? task!
          task = addUsage(current, usage.total)
        },
        executeTool: async (call) => {
          const ran = await runToolCall(call, true)
          if (call.name !== 'toolman_finish_task' && !ran.failed) {
            blockedFinishCount = 0
            blockedFinishGaps = ''
            finishStalled = false
          }
          const criticalInfra =
            call.name === RECIPE_TOOL_NAMES.modelPipeline ||
            /^(execute_project_model|get_bridge_info|verify_scene_against_design_model)$/i.test(
              shortToolName(call.name),
            )
          if (criticalInfra && looksLikeBridgeInfrastructureFailure(ran.output)) {
            infrastructureBlocked = true
            finishStalled = true
          }
          let output = ran.output
          const images = ran.images
          let current = getAgentTask(task!.id) ?? task!

          if (stage === 'parse' && call.name === RECIPE_TOOL_NAMES.writeGeometry && !ran.failed) {
            await runToolCall({
              id: `auto_${randomUUID().slice(0, 8)}`,
              name: RECIPE_TOOL_NAMES.parsePipeline,
              arguments: '{}',
            })
            current = getAgentTask(task!.id) ?? current
          }

          if (
            stage === 'parse' &&
            rasterWallsReadyForImport(workingDirectory) &&
            lastParsePipelineNeedsVision(current)
          ) {
            await runToolCall({
              id: `auto_${randomUUID().slice(0, 8)}`,
              name: RECIPE_TOOL_NAMES.parsePipeline,
              arguments: '{}',
            })
            current = getAgentTask(task!.id) ?? current
          }

          // After import / parse / correction clears blockers, re-enter the fixed pipeline
          // instead of leaving the run on the first needs_model / scattered create_wall.
          const repairTool =
            /^(import_floorplan_to_model|toolman_floorplan_parse_pipeline|toolman_correct_interpretation)$/i.test(
              shortToolName(call.name),
            )
          if (
            stage === 'model' &&
            repairTool &&
            !ran.failed &&
            !hasCompletedModelPipeline(current.history) &&
            modelPipelineBlockers(workingDirectory).length === 0
          ) {
            await runToolCall({
              id: `auto_${randomUUID().slice(0, 8)}`,
              name: RECIPE_TOOL_NAMES.modelPipeline,
              arguments: '{}',
            })
            current = getAgentTask(task!.id) ?? current
          }

          if (call.name !== 'toolman_finish_task') {
            const gate = evaluateCompletionGate(current)
            const shortName = shortToolName(call.name)
            // Bash dumps and long MCP payloads flood the chat; keep a one-line stub for noise tools.
            const compact =
              shortName === 'bash'
                ? compactBashResultForModel(output)
                : compactToolResultForModel(output)
            const needsModelHint =
              call.name === RECIPE_TOOL_NAMES.modelPipeline && /"status"\s*:\s*"needs_model"/.test(compact)
                ? '\n下一步：按 next_step 修好后再次调用 toolman_floorplan_model_pipeline。'
                : ''
            const gapKey = gate.gaps.join('\n')
            const gapsChanged = gapKey !== (current.metadata?.lastGapKey as string | undefined)
            if (!gate.ok && gate.gaps.length > 0 && (gapsChanged || needsModelHint)) {
              current = updateAgentTaskRecord(current.id, {
                metadata: { ...current.metadata, lastGapKey: gapKey },
              })
              output = `${compact}${needsModelHint}\n当前还差：\n- ${gate.gaps.slice(0, 6).join('\n- ')}${
                gate.gaps.length > 6 ? `\n- …另有 ${gate.gaps.length - 6} 项` : ''
              }`
            } else {
              output = `${compact}${needsModelHint}`
            }
          }

          if (call.name === 'toolman_finish_task') {
            const gate = evaluateCompletionGate(current)
            output = JSON.stringify({
              status: gate.ok ? 'passed' : 'blocked',
              awaiting_confirm: gate.awaitingConfirm,
              gaps: gate.gaps,
              ...(gate.ok ? {} : { instruction: '门槛还没过。下一步由你决定，处理完再次调用 toolman_finish_task。' }),
            })
            if (gate.ok) finished = true
            if (!gate.ok) {
              const gapKey = gate.gaps.join('\n')
              if (gapKey && gapKey === blockedFinishGaps) blockedFinishCount += 1
              else {
                blockedFinishGaps = gapKey
                blockedFinishCount = 1
              }
              if (blockedFinishCount >= 2) finishStalled = true
              // The tool call itself succeeded, but the task is not done: show the step as failed.
              const latest = getAgentTask(current.id) ?? current
              const history = [...latest.history]
              const index = history.map((step) => step.id).lastIndexOf(latest.history.at(-1)?.id ?? '')
              if (index >= 0 && history[index]?.title === 'toolman_finish_task') {
                history[index] = { ...history[index]!, status: 'failed', error: `门槛未通过：${gate.gaps.join('；')}`.slice(0, 500) }
                task = updateAgentTaskRecord(latest.id, { history })
              }
            }
          }
          return { result: output, images }
        },
      })

      if (result.finalText?.trim()) {
        const current = getAgentTask(task!.id) ?? task!
        task = updateAgentTaskRecord(current.id, {
          metadata: { ...current.metadata, agentNarration: result.finalText.trim().slice(0, 4000) },
        })
      }

      if (finished) return 'done'
      if (finishStalled || repairStalled) {
        const current = getAgentTask(task!.id) ?? task!
        if (
          resolveSketchUpTaskStage(current) === 'parse' &&
          (current.metadata?.floorplanVisionReviewed === true || current.metadata?.floorplanVisionUnsupported === true)
        ) {
          return 'confirm'
        }
        return 'stalled'
      }
      if (infrastructureBlocked) return 'stalled'
      if (idleReadRounds >= STALL_LIMIT) {
        // More "please try something else" user turns were a major token burner.
        return 'stalled'
      }
      if (result.stopped) return 'stopped'
      if (result.hitRoundLimit) {
        const current = getAgentTask(task!.id) ?? task!
        const gate = evaluateCompletionGate(current)
        if (gate.ok) return 'done'
        // Round limit with open gaps: stop. Restarting another fat loop caused multi-M estimates.
        return 'stalled'
      }
      // Model answered in text without calling finish_task — one nudge max via outer rebuild, then stall.
      const gate = evaluateCompletionGate(task!)
      if (gate.ok) return 'done'
      return 'again'
    }

    let state: 'done' | 'again' | 'stopped' | 'confirm' | 'stalled' = 'again'
    let outerRounds = 0
    let outerGapKey = ''
    let outerGapHits = 0
    while (state === 'again') {
      task = getAgentTask(task.id) ?? task
      if (isTaskBudgetExhausted(task.budget)) {
        return failTask(task, 'Token 预算已耗尽')
      }
      const gapSnapshot = evaluateCompletionGate(task).gaps.join('\n')
      if (gapSnapshot && gapSnapshot === outerGapKey) outerGapHits += 1
      else {
        outerGapKey = gapSnapshot
        outerGapHits = 1
      }
      if (outerGapHits >= UNCHANGED_GAP_OUTER_LIMIT) {
        state = 'stalled'
        break
      }
      outerRounds += 1
      state = await loopOnce()
      if (outerRounds >= maxRoundsFor(task)) break
    }

    task = getAgentTask(task.id) ?? task
    if (state === 'stopped' || task.status === 'paused' || task.status === 'cancelled') return task

    const gate = evaluateCompletionGate(task)
    if (state === 'confirm') {
      // Only treat as parse-complete when the gate actually passes; stalled+vision
      // with remaining blockers must fail instead of fake-confirm.
      if (gate.ok) return await completeTask(task, gate)
      const reason = `识别尚未达到可确认门槛：${gate.gaps.join('；')}`
      const failed = updateAgentTaskRecord(task.id, {
        metadata: { ...task.metadata, completionGate: { ok: false, gaps: gate.gaps, at: Date.now() } },
      })
      return failTask(failed, reason)
    }
    if (gate.ok) return await completeTask(task, gate)

    const reason = `任务结束时仍有缺口：${gate.gaps.join('；')}`
    const failed = updateAgentTaskRecord(task.id, {
      metadata: { ...task.metadata, completionGate: { ok: false, gaps: gate.gaps, at: Date.now() } },
    })
    return failTask(failed, reason)
  } catch (error) {
    if (error instanceof ProviderError || error instanceof TaskAgentLoopError) {
      const current = getAgentTask(task.id) ?? task
      if (isTerminalTaskStatus(current.status)) return current
      const gate = evaluateCompletionGate(current)
      if (gate.ok) return await completeTask(current, gate)
      const reason =
        error instanceof ProviderError
          ? `模型服务出错，未能继续修复：${error.message.slice(0, 300)}。仍有缺口：${gate.gaps.join('；') || '无'}。可以换用其他模型或释放显存后重试。`
          : error.message
      return failTask(current, reason)
    }
    throw error
  } finally {
    releaseAgentTaskLock(task.id)
  }
}
