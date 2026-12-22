import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative } from 'node:path'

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
import { isTerminalTaskStatus, TASK_PAUSED_FROM_STATUS_KEY } from '../state-machine'
import { registerTaskArtifact } from '../artifact.service'
import {
  emitTaskFinished,
  emitTaskPaused,
  emitTaskReflection,
  emitTaskStepStarted,
  emitTaskToolFinished,
  emitTaskToolStarted,
} from '../task-event.service'
import { getTaskWorkspacePaths, resolveTaskToolWorkingDirectory } from '../task-workspace.service'
import {
  DESIGN_PREVIEW_PATH,
  IMPORTS_DIR,
  pruneFloorplanWorkspace,
  writeFloorplanConfirmation,
  resolveInterpretation,
  resolveParseJson,
  WALL_OVERLAY_PATH,
} from '../floorplan-artifacts'
import { resolveFloorplanParseSource } from '../planner/plan-repair-sketchup'
import { readAgentUserTurns } from './agent-route'
import { evaluateCompletionGate } from './completion-gate'
import { runFloorplanModelPipeline } from './model-pipeline'
import {
  SCRIPT_STAGE_LOCAL_TOOLS,
  designModelStamp,
  runFloorplanParsePipeline,
  summarizeParseQuality,
  SURFACE_PREVIEW_PATH,
} from './parse-pipeline'
import { isRecipeTool, RECIPE_TOOL_NAMES } from './recipe-tool-names'
import { createRepeatedReadTracker, isReadOnlyTool } from './read-tracker'
import { executeRecipeTool, SKETCHUP_RECIPE_TOOL_DEFS } from './recipe-tools'
import { buildSkillPrompt } from './stage-skills'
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

interface TaskAgentLoopOptions {
  workerId?: string
  signal?: AbortSignal
}

/** Consecutive rounds that only repeat reads already answered (nothing changed in between). */
const STALL_LIMIT = 4
const BINARY_FILE_RE = /\.(dwg|dxf|skp|skb|pdf|png|jpe?g|webp|gif|zip)$/i

/** fs_read on a drawing or image returns bytes, not anything the model can use. */
export function binaryReadNotice(path: string): string | null {
  if (!BINARY_FILE_RE.test(path.trim())) return null
  return /\.(dwg|dxf)$/i.test(path.trim())
    ? `${path} 是 CAD 二进制文件，fs_read 读出来是乱码。toolman_floorplan_parse_pipeline 会解析它；解析后的报告在 .toolman/su/floorplan_parse_report.md，叠加图用 toolman_view_image 看 scripts/su_phases/floorplan_wall_overlay.png。`
    : `${path} 是二进制文件，fs_read 读出来是乱码。图片用 toolman_view_image 查看。`
}
/** Tool results longer than this are shrunk for the model; the full text stays under task tool-results/. */
const MODEL_TOOL_RESULT_CHARS = 6_000
/** Text the model asked to read in full (a skill, a file). */
const FULL_TEXT_TOOL_RESULT_CHARS = 30_000
const FULL_RESULT_MARK = '\n…（完整结果'

/** Scene listings: the model picks ids out of these, so they get room for every row. */
const ENTITY_LIST_TOOL_RESULT_CHARS = 12_000
const ENTITY_LIST_TOOLS = new Set(['query_entities', 'resolve_entities', 'get_selection_info'])

export function toolResultCharLimit(toolName: string): number {
  if (toolName === RECIPE_TOOL_NAMES.readSkill || shortToolName(toolName) === 'fs_read') return FULL_TEXT_TOOL_RESULT_CHARS
  return ENTITY_LIST_TOOLS.has(shortToolName(toolName)) ? ENTITY_LIST_TOOL_RESULT_CHARS : MODEL_TOOL_RESULT_CHARS
}
const RECENT_TOOL_RESULTS = 8
/** Same completion gaps this many outer loops → stop instead of burning tokens. */
const UNCHANGED_GAP_OUTER_LIMIT = 3
/** Cap full model-pipeline invocations per task (skipGeometry retries still count). */
const MODEL_PIPELINE_ATTEMPT_LIMIT = 2
const toolCallingCache = new Map<string, true>()

/** The assistant's token cap applies per user turn; a conversation task keeps adding turns. */
function turnBudgetExhausted(task: AgentTask): boolean {
  const baseline = Number(task.metadata?.turnTokenBaseline ?? 0)
  const used = Math.max(0, task.budget.used.total - (Number.isFinite(baseline) ? baseline : 0))
  return isTaskBudgetExhausted({ ...task.budget, used: { ...task.budget.used, total: used } })
}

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

const KEPT_MODEL_ROUNDS = 40

/** The exact request and raw reply of each model round, so a failed task can be replayed against any model. */
function recordModelRound(
  task: AgentTask,
  entry: { model: string; round: number; messages: ChatMessage[]; tools: ToolDefinition[]; text: string; thinking: string; toolCalls: unknown[] },
): void {
  const warn = (error: unknown) =>
    logStructured('task-runtime', 'warn', `model round not recorded: ${error instanceof Error ? error.message : String(error)}`)
  try {
    const dir = join(getTaskWorkspacePaths(task).taskRoot, 'logs', 'model-rounds')
    const { tools, ...rest } = entry
    const name = `${Date.now()}-r${String(entry.round).padStart(2, '0')}.json`
    const body = JSON.stringify({ ...rest, tools }, null, 1)
    // Late-round requests run to megabytes; a sync write here stalls the main process UI.
    void (async () => {
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, name), body)
      const files = (await readdir(dir)).filter((file) => file.endsWith('.json')).sort()
      await Promise.all(
        files.slice(0, Math.max(0, files.length - KEPT_MODEL_ROUNDS)).map((old) => rm(join(dir, old), { force: true })),
      )
    })().catch(warn)
  } catch (error) {
    warn(error)
  }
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

const COMPACT_ENTITY_LIMIT = 60
/** Row counts tried without boxes (~70 chars a row) until the listing fits. */
const LEAN_ENTITY_LIMITS = [150, 100, 60, 30]
const ID_LIST_LIMIT = 500

function compactIdList(value: unknown): unknown {
  if (!Array.isArray(value)) return value
  return value.length <= ID_LIST_LIMIT ? value : [...value.slice(0, ID_LIST_LIMIT), `…另 ${value.length - ID_LIST_LIMIT} 个`]
}

function roundBox(value: unknown): unknown {
  if (!value || typeof value !== 'object') return undefined
  const box = value as { min?: unknown; max?: unknown }
  const round = (point: unknown) =>
    Array.isArray(point) ? point.map((n) => (typeof n === 'number' ? Math.round(n) : n)) : point
  return { min: round(box.min), max: round(box.max) }
}

/** Entity rows keep whatever addresses the entity (id, parent) — the model acts on these. */
function compactEntity(item: unknown, lean = false): unknown {
  if (!item || typeof item !== 'object') return item
  const entity = item as Record<string, unknown>
  const row: Record<string, unknown> = {
    id: entity.entityID ?? entity.entity_id ?? entity.entityId ?? entity.id,
    name: entity.name || undefined,
    type: entity.type ?? entity.entity_type,
    layer: entity.layer,
    parent: entity.parent ?? entity.parent_name ?? entity.outliner_path,
    material: entity.material,
    material_opacity: entity.material_opacity,
    area_m2: entity.area_m2,
    bbox_mm: lean ? undefined : roundBox(entity.bounding_box ?? entity.bbox),
  }
  return Object.fromEntries(Object.entries(row).filter(([, value]) => value !== undefined && value !== ''))
}

const COMPACT_FACE_IDS_PER_MATERIAL = 30

/** Named groups and components first; bare faces and edges are counted, and faces listed by material. */
function compactEntityList(entities: unknown[], lean = false, rowLimit = COMPACT_ENTITY_LIMIT): Record<string, unknown> {
  const isObject = (item: unknown): item is Record<string, unknown> => Boolean(item) && typeof item === 'object'
  const addressable = (item: unknown) =>
    isObject(item) && (Boolean(item.name) || item.type === 'group' || item.type === 'component')
  const parentOf = (item: unknown) =>
    isObject(item) ? String(item.parent ?? item.parent_name ?? item.outliner_path ?? '') : ''
  // Top-level groups first: whatever is cut, the model still sees the whole first level of the Outliner.
  const kept = entities.filter(addressable).sort((a, b) => Number(Boolean(parentOf(a))) - Number(Boolean(parentOf(b))))
  const bare = entities.filter((item) => !addressable(item))
  const pool = kept.length ? kept : bare
  const rows = pool.slice(0, rowLimit)
  const omittedByParent: Record<string, number> = {}
  for (const item of pool.slice(rowLimit)) {
    const parent = parentOf(item) || '(model)'
    omittedByParent[parent] = (omittedByParent[parent] ?? 0) + 1
  }
  const counts: Record<string, number> = {}
  // Faces have no names; their material is what tells frame from glass, so list ids per material.
  const facesByMaterial: Record<string, { count: number; ids: string[] }> = {}
  for (const item of bare) {
    const type = isObject(item) ? String(item.type ?? item.entity_type ?? 'unknown') : 'unknown'
    counts[type] = (counts[type] ?? 0) + 1
    if (type !== 'face' || !isObject(item)) continue
    const key = String(item.material || '(无材质)')
    const bucket = (facesByMaterial[key] ??= { count: 0, ids: [] })
    bucket.count += 1
    if (bucket.ids.length < COMPACT_FACE_IDS_PER_MATERIAL) bucket.ids.push(String(item.entityID ?? item.id ?? ''))
  }
  const omitted = pool.length - rows.length
  return {
    entities: rows.map((row) => compactEntity(row, lean)),
    ...(lean ? { note: '实体较多，已省略 bbox_mm；需要坐标时按 id 或 parent_id 缩小范围再查。' } : {}),
    ...(kept.length && bare.length ? { unnamed_geometry_counts: counts } : {}),
    ...(kept.length && Object.keys(facesByMaterial).length ? { faces_by_material: facesByMaterial } : {}),
    ...(omitted > 0 ? { entities_omitted: omitted, omitted_by_parent: omittedByParent } : {}),
  }
}

const SHRINK_STEPS: Array<[items: number, chars: number]> = [
  [20, 600],
  [10, 300],
  [5, 160],
  [2, 80],
]

/** Every key stays; long arrays keep their first items and long strings their start. */
function shrinkValue(value: unknown, items: number, chars: number, depth = 0): unknown {
  if (typeof value === 'string') return value.length > chars ? `${value.slice(0, chars)}…` : value
  if (Array.isArray(value)) {
    const head = value.slice(0, items).map((item) => shrinkValue(item, items, chars, depth + 1))
    return value.length > items ? [...head, `…另有 ${value.length - items} 项`] : head
  }
  if (!value || typeof value !== 'object') return value
  if (depth >= 6) return '{…}'
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, shrinkValue(item, items, chars, depth + 1)]),
  )
}

function shrinkJson(parsed: Record<string, unknown>, limit: number): string {
  const { tree: _tree, operations_preview: _preview, ...rest } = parsed
  const body: Record<string, unknown> = { ...rest }
  if (body.organization) body.organization = slimOrganization(body.organization)
  // Ids and entity rows are what the model acts on: they stay out of the generic shrinking.
  const entities = Array.isArray(parsed.entities) ? parsed.entities : null
  const ids = entities && Array.isArray(parsed.entity_ids) ? { entity_ids: compactIdList(parsed.entity_ids) } : {}
  if (entities) {
    delete body.entities
    delete body.entity_ids
  }
  let text = ''
  // Every row without boxes beats some rows with boxes.
  const variants: Array<[lean: boolean, rows: number]> = !entities
    ? [[false, 0]]
    : [
        ...(entities.length <= COMPACT_ENTITY_LIMIT ? [[false, COMPACT_ENTITY_LIMIT] as [boolean, number]] : []),
        ...LEAN_ENTITY_LIMITS.map((rows) => [true, rows] as [boolean, number]),
      ]
  for (const [lean, rowLimit] of variants) {
    const entityRows = entities
      ? { entity_count: entities.length, ...compactEntityList(entities, lean, rowLimit) }
      : {}
    for (const [items, chars] of SHRINK_STEPS) {
      text = JSON.stringify({ ...(shrinkValue(body, items, chars) as Record<string, unknown>), ...ids, ...entityRows })
      if (text.length <= limit) return text
    }
  }
  return text.slice(0, limit)
}

/**
 * What the model sees of a tool result. Short results pass unchanged; longer ones keep
 * every key with arrays and strings cut short, and say where the full text is.
 */
export function compactToolResultForModel(
  output: string,
  options: { limit?: number; file?: string } = {},
): string {
  const limit = options.limit ?? MODEL_TOOL_RESULT_CHARS
  if (output.includes(FULL_RESULT_MARK)) return output
  const where = options.file
    ? `${FULL_RESULT_MARK}共 ${output.length} 字符，需要时用 fs_read 读取 ${options.file}）`
    : `${FULL_RESULT_MARK}共 ${output.length} 字符，在任务 tool-results 目录）`
  const start = output.indexOf('{')
  const end = output.lastIndexOf('}')
  let parsed: Record<string, unknown> | null = null
  if (start >= 0 && end > start && !output.slice(0, start).trim()) {
    try {
      const value = JSON.parse(output.slice(start, end + 1)) as unknown
      if (value && typeof value === 'object' && !Array.isArray(value)) parsed = value as Record<string, unknown>
    } catch {
      parsed = null
    }
  }
  if (output.length <= limit) {
    if (parsed && (parsed.organization || parsed.tree || parsed.operations_preview)) return shrinkJson(parsed, limit)
    return output
  }
  if (!parsed) return `${output.slice(0, limit)}${where}`
  const walls = parsed.walls && typeof parsed.walls === 'object' ? (parsed.walls as Record<string, unknown>) : null
  const isDesignFile = !parsed.status && (parsed.kind === 'design_model_index' || walls || parsed.domains)
  if (isDesignFile) {
    const summary = {
      status: 'ok',
      note: '这是 design_model 文件摘要。门窗、空间的索引用 toolman_read_design_model 的 openings / spaces。',
      wall_count: walls ? Object.keys(walls).length : undefined,
      walls: walls ? compactData(walls) : undefined,
      domains: parsed.domains,
      import_sessions: parsed.import_sessions ? Object.keys(parsed.import_sessions as object) : undefined,
    }
    return `${shrinkJson(summary, limit)}${where}`
  }
  return `${shrinkJson(parsed, limit)}${where}`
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
  const prompt = buildSkillPrompt(task, evaluateCompletionGate(task).gaps)
  return [
    '你是 Toolman 的 SketchUp 建模智能体。用户要什么（只解析、建模、局部修改、提问，还是先等用户确认）、下一步用哪个工具，都由你读用户原话和工具结果后自己决定。',
    `工作目录：${workingDirectory}。路径参数使用相对路径。constraints_path 可以省略，校验工具会在项目目录里查找。`,
    '下面的技能只是参考，用不用由你判断。',
    '程序会列出本任务已开始的工作还有哪些没做完（“当前状态”）。这些是事实，不是命令：和用户要求无关的项可以不做。',
    '结束时调用 toolman_finish_task：summary 写给用户的结果；还有未完成项而你认为不需要做时，在 open_items_reason 写明原因；需要用户先确认（例如确认识别结果再落模）时设 awaiting_confirmation=true。只是回答问题时直接用文字回复。',
    '工具名必须使用提供的完整名称（MCP 工具形如 mcp__sketchup-mcp-server__xxx）。',
    'summary 用简体中文写结果和待确认项，不要罗列内部路径或工具清单。',
    '',
    prompt,
  ].join('\n')
}

function floorsGeometryAlreadyBuilt(task: AgentTask): boolean {
  // Explicit false wins (e.g. scene was cleared / bridge down) over older history.
  if (task.metadata?.floorplanGeometryReady === false) return false
  // Only trust geometry-ready after an execute that actually wrote walls.
  let wroteWallsAt = -1
  for (let i = task.history.length - 1; i >= 0; i -= 1) {
    const step = task.history[i]
    if (!isTaskToolStepRecord(step) || step.status !== 'completed') continue
    const short = shortToolName(parseTaskToolStepInput(step.input).toolName)
    if (short === 'import_floorplan_to_model' || short === 'toolman_floorplan_parse_pipeline') break
    if (short !== 'execute_project_model') continue
    const text = step.output?.text ?? ''
    if (/"status"\s*:\s*"success"/.test(text) && !/"raw_count"\s*:\s*0/.test(text) && !/"created"\s*:\s*0/.test(text)) {
      wroteWallsAt = i
      break
    }
  }
  if (wroteWallsAt < 0) return false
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
  const messages: ChatMessage[] = [{ role: 'system', content: buildSystemPrompt(task, workingDirectory) }]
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
  // Floorplan memory and drawing refs describe open floorplan work; for anything else they are noise.
  const floorplanOpen = evaluateCompletionGate(task).gaps.length > 0
  const memory = task.metadata?.floorplanWorkMemory
  const memoryShown = Boolean(floorplanOpen && memory && typeof memory === 'object')
  if (memoryShown) {
    // lastStatus repeats a tool result that is already in the conversation.
    const { lastStatus: _lastStatus, lastTool: _lastTool, ...facts } = memory as Record<string, unknown>
    messages.push({
      role: 'user',
      content: `工作记忆：${JSON.stringify(facts)}`,
    })
  }
  // Path-only refs by default. Re-injecting PNG base64 every rebuild blew local token
  // estimates and context; the model must call toolman_view_image when it needs pixels.
  const sourceImage = floorplanOpen ? parseSourceImage(workingDirectory) : null
  if (sourceImage) {
    messages.push({
      role: 'user',
      content: `源图纸：${sourceImage.rel}（需要看图时调用 toolman_view_image）`,
    })
  }
  const overlayPath = join(workingDirectory, 'scripts/su_phases/floorplan_wall_overlay.png')
  if (floorplanOpen && existsSync(overlayPath)) {
    messages.push({
      role: 'user',
      content: '墙体叠加图：scripts/su_phases/floorplan_wall_overlay.png（需要看图时调用 toolman_view_image）',
    })
  }
  if (recentStart > 0) {
    messages.push({
      role: 'user',
      content: `此前已执行 ${recentStart} 步。下面保留最近 ${RECENT_TOOL_RESULTS} 次工具结果，完整 JSON 在任务文件里。${
        memoryShown ? '更早的核对结论在工作记忆里。' : '需要更早的结果时，重新调用对应工具查看。'
      }`,
    })
  }
  const turns = readAgentUserTurns(task)
  let nextTurn = 0
  const pushTurnsUpTo = (historyIndex: number) => {
    while (nextTurn < turns.length && turns[nextTurn]!.historyStart <= historyIndex) {
      const turn = turns[nextTurn]!
      const latest = nextTurn === turns.length - 1
      const next = turns[nextTurn + 1]
      // A resent message whose earlier run left no tool results only repeats the request.
      if (next && next.historyStart === turn.historyStart && next.text.trim() === turn.text.trim()) {
        nextTurn += 1
        continue
      }
      messages.push({
        role: 'user',
        content: latest
          ? turns.length > 1
            ? `（本轮消息）${turn.text.slice(0, 6000)}`
            : turn.text.slice(0, 6000)
          : `（之前的消息，下面是当时的工具结果）${turn.text.slice(0, 1500)}`,
      })
      nextTurn += 1
    }
  }
  for (const [index, step] of toolSteps.entries()) {
    pushTurnsUpTo(task.history.indexOf(step))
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
          ? '{"status":"ok","note":"较早结果已省略，按当前状态继续。"}'
          : superseded
            ? '{"status":"ok","reused":true,"note":"同一读取的后续结果见最后一次。"}'
            : compactToolResultForModel(text, { limit: toolResultCharLimit(input.toolName) }),
    })
  }
  pushTurnsUpTo(Number.POSITIVE_INFINITY)
  const turnStart = Number(task.metadata?.turnHistoryStart ?? 0)
  if (task.history.length > turnStart) {
    const gate = evaluateCompletionGate(task)
    messages.push({
      role: 'user',
      content: gate.gaps.length
        ? `以上是已执行的工具结果。当前状态（本任务已开始、还没做完的项）：\n- ${gate.gaps.join('\n- ')}\n要不要做、怎么做由你按用户要求决定。`
        : '以上是已执行的工具结果。用户的要求是否已经做到，由你对照这些结果判断。',
    })
  }
  return messages
}

/** Successful scene/file edits of the current turn, e.g. "create_group ×1、delete_entity ×2". */
export function summarizeTurnEdits(task: AgentTask): string {
  const turnStart = Number(task.metadata?.turnHistoryStart ?? 0)
  const counts = new Map<string, number>()
  for (const step of task.history.slice(turnStart)) {
    if (!isTaskToolStepRecord(step) || step.status !== 'completed') continue
    const toolName = parseTaskToolStepInput(step.input).toolName || step.title
    if (!toolName || isReadOnlyTool(toolName) || toolName === RECIPE_TOOL_NAMES.finish) continue
    const short = shortToolName(toolName)
    counts.set(short, (counts.get(short) ?? 0) + 1)
  }
  return [...counts].map(([name, count]) => `${name} ×${count}`).join('、')
}

interface ToolRun {
  output: string
  /** The persisted step text: the result as the model should see it, with the full-result path. */
  forModel?: string
  failed: boolean
  images?: Array<{ label: string; dataUrl: string }>
}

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

function stepOutputText(step: TaskStepRecord): string {
  const output = step.output
  if (typeof output === 'string') return output
  if (output && typeof output === 'object' && 'text' in output && typeof output.text === 'string') return output.text
  return ''
}

/** A second clean execute rebuilds walls and deletes floors, ceilings, and groups. */
export function destructiveCleanExecute(
  history: ReadonlyArray<TaskStepRecord>,
  toolName: string,
  argsJson: string,
): string | null {
  if (shortToolName(toolName) !== 'execute_project_model') return null
  let clean = true
  try {
    const args = JSON.parse(argsJson || '{}') as { clean_before_execute?: unknown }
    if (args.clean_before_execute === false) clean = false
  } catch {
    clean = true
  }
  if (!clean) return null

  let executeAt = -1
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const step = history[index]!
    if (!isTaskToolStepRecord(step) || step.status !== 'completed') continue
    if (shortToolName(parseTaskToolStepInput(step.input).toolName) !== 'execute_project_model') continue
    const text = stepOutputText(step)
    if (/"status"\s*:\s*"success"/.test(text) && !/"raw_count"\s*:\s*0/.test(text) && !/"created"\s*:\s*0/.test(text)) {
      executeAt = index
      break
    }
  }
  if (executeAt < 0) return null

  for (let index = history.length - 1; index > executeAt; index -= 1) {
    const step = history[index]!
    if (!isTaskToolStepRecord(step) || step.status === 'pending') continue
    if (shortToolName(parseTaskToolStepInput(step.input).toolName) !== 'verify_scene_against_design_model') continue
    const text = `${step.error ?? ''} ${stepOutputText(step)}`
    const missing = [...text.matchAll(/"name"\s*:\s*"([^"]+)"/g)].map((match) => match[1]!)
    const onlySurfaces =
      missing.length > 0 && missing.every((name) => name.startsWith('地面') || name.startsWith('吊顶'))
    const wallProblem = /缺失 墙_|bbox_mismatch|"kind"\s*:\s*"wall"/.test(text)
    if (onlySurfaces && !wallProblem) {
      return '这次 execute_project_model 清场重建了墙和门窗，之前的地面、天花和分组随之删除。需要时重新调用 toolman_wall_contour_floors、toolman_ceiling_zones 和 organize_project_entities。'
    }
    return null
  }
  return null
}

/** execute_project_model reports success with raw_count 0 when design_model has no walls. */
export function executeBuiltNothing(toolName: string, output: string): string | null {
  if (shortToolName(toolName) !== 'execute_project_model') return null
  if (!/"status"\s*:\s*"success"/.test(output) || !/"raw_count"\s*:\s*0\b/.test(output)) return null
  return 'execute_project_model 没有写入任何墙：design_model 里没有墙。先调用 toolman_floorplan_parse_pipeline 导入图纸，再落模。'
}

/** Keep the model's chosen SketchUp tool when it used a short or toolman_ name. */
export function resolveChosenToolName(name: string, tools: ToolDefinition[]): string {
  if (tools.some((tool) => tool.function.name === name)) return name
  const stripped = name.startsWith('toolman_') ? name.slice('toolman_'.length) : name
  const short = shortToolName(stripped)
  const matches = tools.filter((tool) => tool.function.name.includes('__') && shortToolName(tool.function.name) === short)
  return matches.length === 1 ? matches[0]!.function.name : name
}

/** Recipe tools, SketchUp MCP tools and the local script tools. Same set for every request. */
export function agentTools(tools: ToolDefinition[]): ToolDefinition[] {
  return tools.filter((tool) => {
    const name = tool.function.name
    if (isRecipeTool(name)) return true
    if (name.includes('__')) return /sketchup-mcp-server/i.test(name)
    return SCRIPT_STAGE_LOCAL_TOOLS.has(name) || name === 'fs_read'
  })
}

export const LOAD_TOOLS_NAME = 'toolman_load_tools'

/** Core scene inspection & common edit tools sent every round; all other tools load on demand via toolman_load_tools (and stay directly callable). */
const SCENE_TOOLS = new Set([
  'get_scene_info',
  'query_entities',
  'create_group',
  'move_into_group',
  'delete_entity',
  'apply_material',
  'create_box',
  'search_components',
  'place_component',
])

const ALWAYS_SENT_LOCAL_TOOLS = new Set<string>([
  RECIPE_TOOL_NAMES.finish,
  RECIPE_TOOL_NAMES.viewImage,
  RECIPE_TOOL_NAMES.readSkill,
  'fs_read',
  'fs_list',
])

/** High-level floorplan pipeline/verification tools sent while floorplan work is open; primitives load on demand. */
const FLOORPLAN_SKETCHUP_TOOLS = new Set([
  'execute_project_model',
  'verify_scene_against_design_model',
  'organize_project_entities',
  'capture_design',
])

/** Local pipeline tools that only work through the SketchUp MCP import/execute tools. */
const FLOORPLAN_PIPELINE_LOCAL_TOOLS = new Set<string>([
  RECIPE_TOOL_NAMES.parsePipeline,
  RECIPE_TOOL_NAMES.modelPipeline,
])

/** Local design_model file tools; meaningful for parse-only work even without SketchUp MCP. */
const FLOORPLAN_FILE_LOCAL_TOOLS = new Set<string>([
  RECIPE_TOOL_NAMES.readModel,
  RECIPE_TOOL_NAMES.correct,
])

/** Short names only the SketchUp MCP toolset provides; their presence means it is enabled and connected. */
const SKETCHUP_MCP_MARKER_TOOLS = new Set([
  'get_scene_info',
  'execute_project_model',
  'import_source_pipeline',
  'import_floorplan_to_model',
  'verify_scene_against_design_model',
])

/**
 * Tools whose schemas go to the model this round: the scene tools, finish/skill/file reading,
 * the floorplan tools while floorplan work is open, anything already loaded, and a loader whose
 * description lists every other tool. Every allowed tool stays callable; the rest only cost a
 * catalog line until used. Small models lose track of the request under ~50k chars of schemas.
 */
export function toolsToSend(
  allowed: ToolDefinition[],
  loaded: ReadonlySet<string>,
  floorplanOpen = false,
): ToolDefinition[] {
  const sent: ToolDefinition[] = []
  const rest: ToolDefinition[] = []
  // The agent is general-purpose: pipeline schemas are only resident when the SketchUp MCP
  // toolset is actually in the allowed list. Without it they can only fail, so they stay in
  // the loadable catalog (still callable, just not re-sent every round).
  const sketchupMcpAvailable = allowed.some((tool) =>
    SKETCHUP_MCP_MARKER_TOOLS.has(shortToolName(tool.function.name)),
  )
  const pipelineCore = floorplanOpen && sketchupMcpAvailable
  for (const tool of allowed) {
    const name = tool.function.name
    const short = shortToolName(name)
    const core = name.includes('__')
      ? SCENE_TOOLS.has(short) || (pipelineCore && FLOORPLAN_SKETCHUP_TOOLS.has(short))
      : ALWAYS_SENT_LOCAL_TOOLS.has(name) ||
        (floorplanOpen && FLOORPLAN_FILE_LOCAL_TOOLS.has(name)) ||
        (pipelineCore && FLOORPLAN_PIPELINE_LOCAL_TOOLS.has(name))
    if (core || loaded.has(name)) sent.push(tool)
    else rest.push(tool)
  }
  if (rest.length === 0) return sent
  const { groups, ungrouped } = catalogGroups(rest)
  const groupText = [...groups].map(([label, members]) => `${label}（${members.length} 个）`).join('、')
  sent.push({
    type: 'function',
    function: {
      name: LOAD_TOOLS_NAME,
      description:
        `加载更多工具的完整参数说明，加载后下一轮即可调用（也可以直接调用）。可加载：${ungrouped.map((tool) => shortToolName(tool.function.name)).join('、')}` +
        (groupText ? `。另有按类别的工具，names 填类别名可列出其中的工具：${groupText}` : ''),
      parameters: {
        type: 'object',
        properties: {
          names: { type: 'array', items: { type: 'string' }, description: '要加载的工具名或类别名' },
        },
        required: ['names'],
      },
    },
  })
  return sent
}

/** Narrow tool families shown in the loader as one category each, listed on request. */
const TOOL_CATALOG_GROUPS: Array<[label: string, pattern: RegExp]> = [
  [
    '户型导入与修复',
    /imported|^(register_import_source|prepare_import_source|extract_floorplan_source|generate_source_interpretation|record_import_stage_timing|import_source_pipeline|import_floorplan_to_model|get_import_summary|validate_import_source_constraints|list_import_sessions|review_model_against_import_source|review_import_stages|record_import_correction|merge_sheet_into_design_model|apply_design_model_correction)$/,
  ],
  [
    '设计规则与设计师档案',
    /designer_profile|^(get_design_rules|set_design_clearance|set_fixture_dimension|set_design_preference)$/,
  ],
  ['版本与报告', /version|report$/],
  ['渲染与视觉反馈', /visual_feedback|render_|^(capture_project_snapshot|compare_floorplan_to_screenshot)$/],
  ['在线模型库', /sketchfab|warehouse/],
]

function catalogGroups(tools: ToolDefinition[]): {
  groups: Map<string, ToolDefinition[]>
  ungrouped: ToolDefinition[]
} {
  const members = new Map<string, ToolDefinition[]>()
  for (const tool of tools) {
    const label = TOOL_CATALOG_GROUPS.find(([, pattern]) => pattern.test(shortToolName(tool.function.name)))?.[0]
    if (label) members.set(label, [...(members.get(label) ?? []), tool])
  }
  const groups = new Map([...members].filter(([, list]) => list.length >= 2))
  const grouped = new Set([...groups.values()].flat())
  return { groups, ungrouped: tools.filter((tool) => !grouped.has(tool)) }
}

/** Resolve loader names (short or full) to allowed tool names; a category name lists its tools. */
export function resolveLoadToolNames(
  names: unknown,
  allowed: ToolDefinition[],
): { loaded: string[]; unknown: string[]; groups: Record<string, string[]> } {
  const loaded: string[] = []
  const unknown: string[] = []
  const groups: Record<string, string[]> = {}
  const catalog = catalogGroups(allowed).groups
  for (const raw of Array.isArray(names) ? names : [names]) {
    const name = String(raw ?? '').trim()
    if (!name) continue
    const resolved = resolveChosenToolName(name, allowed)
    const members = catalog.get(name.replace(/（.*$/, ''))
    if (allowed.some((tool) => tool.function.name === resolved)) loaded.push(resolved)
    else if (members) {
      groups[name] = members.map((tool) => {
        const first = (tool.function.description ?? '').replace(/^\[[^\]]*\]\s*/, '').split(/[\n。.]/)[0].trim()
        return first ? `${shortToolName(tool.function.name)}：${first.slice(0, 60)}` : shortToolName(tool.function.name)
      })
    } else unknown.push(name)
  }
  return { loaded, unknown, groups }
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
    if (!turnProducedFloorplanOutput(task)) break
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

const FLOORPLAN_OUTPUT_TOOLS = new Set<string>([
  RECIPE_TOOL_NAMES.parsePipeline,
  RECIPE_TOOL_NAMES.modelPipeline,
  RECIPE_TOOL_NAMES.parse,
  RECIPE_TOOL_NAMES.correct,
  RECIPE_TOOL_NAMES.writeGeometry,
  RECIPE_TOOL_NAMES.writeBrief,
  'import_floorplan_to_model',
  'import_source_pipeline',
  'execute_project_model',
  'apply_design_model_correction',
])

/** Parse and model previews belong to a turn only when that turn parsed or built; the files stay on disk across turns. */
function turnProducedFloorplanOutput(task: AgentTask): boolean {
  const turnStart = Number(task.metadata?.turnHistoryStart ?? 0)
  return task.history.slice(turnStart).some((step) => {
    if (!isTaskToolStepRecord(step) || step.status !== 'completed') return false
    const toolName = parseTaskToolStepInput(step.input).toolName || step.title
    return FLOORPLAN_OUTPUT_TOOLS.has(shortToolName(toolName))
  })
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
  if (!turnProducedFloorplanOutput(task)) return
  for (const [rel, name] of [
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

interface FinishDecision {
  /** The model wants the user to confirm (e.g. the parse) before it goes on. */
  awaitingConfirmation?: boolean
  /** Why the model finished while some state facts were still open. */
  openItemsReason?: string
  summary?: string
}

async function completeTask(task: AgentTask, decision: FinishDecision = {}): Promise<AgentTask> {
  const openGaps = evaluateCompletionGate(task).gaps
  const awaiting = decision.awaitingConfirmation === true
  const confirmation = awaiting
    ? await presentParseConfirmation(task, openGaps.filter((gap) => !gap.startsWith('识别已通过')))
    : null
  if (!awaiting) presentModelDeliverables(task)
  const reason = decision.openItemsReason?.trim()
  const completed = updateAgentTaskRecord(task.id, {
    status: 'completed',
    currentStepId: null,
    metadata: {
      ...task.metadata,
      completionGate: { ok: openGaps.length === 0, gaps: openGaps, at: Date.now() },
      awaitingFloorplanConfirm: awaiting,
      ...(confirmation ? { floorplanConfirmation: confirmation } : {}),
      ...(openGaps.length && reason && !awaiting ? { finishOverride: { gaps: openGaps, reason, at: Date.now() } } : {}),
      ...(decision.summary?.trim() ? { agentNarration: decision.summary.trim().slice(0, 4000) } : {}),
    },
  })
  emitTaskFinished(completed, 'completed')
  logStructured(
    'task-runtime',
    'info',
    `task agent loop completed: ${task.id} awaitingConfirm=${awaiting} open=${openGaps.length}`,
  )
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

/** Paths in tool results are relative to the working directory, where fs_read resolves them. */
function modelVisiblePath(task: AgentTask, file: string): string {
  try {
    const root = resolveTaskToolWorkingDirectory(task)
    const rel = relative(root, file)
    return rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel : file
  } catch {
    return file
  }
}

function persistStep(task: AgentTask, call: ToolCall, status: TaskStepRecord['status'], output: string): AgentTask {
  const stepId = randomUUID()
  const file = join(toolResultsDir(task), `${stepId}.txt`)
  try {
    writeFileSync(file, output, 'utf8')
  } catch {
    // History still keeps the (possibly shortened) text.
  }
  const stored = compactToolResultForModel(output, {
    limit: toolResultCharLimit(call.name),
    file: modelVisiblePath(task, file),
  })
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
  return compactToolResultForModel(output, { file: modelVisiblePath(task, file) })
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
    const { roundLimitPause: _roundLimitPause, ...runMetadata } = task.metadata ?? {}
    task = updateAgentTaskRecord(task.id, { status: 'executing', metadata: runMetadata })
    task = syncTaskTokenLimitFromAssistant(task)
    const assistant = task.assistantId ? getAssistantRow(task.assistantId) : null
    const runtime = parseAssistantRuntime(assistant, task.workspaceId)
    const context = { ...buildToolContext(task), signal: options.signal }

    const mcpTools = await resolveToolDefinitions(runtime.mcpServerIds, {
      notesEnabled: true,
      autonomousMode: true,
      computerUseEnabled: false,
    })
    const allTools: ToolDefinition[] = [...SKETCHUP_RECIPE_TOOL_DEFS, ...mcpTools]
    const toolNames = allTools.map((tool) => tool.function.name)
    let tools = agentTools(allTools)
    const loadedTools = new Set<string>()
    const sentTools: ToolDefinition[] = []
    let floorplanOpen = evaluateCompletionGate(task).gaps.length > 0
    const refreshSentTools = () =>
      sentTools.splice(0, sentTools.length, ...toolsToSend(tools, loadedTools, floorplanOpen))
    const workingDirectory = context.workingDirectory ?? '.'
    let visionSupported = configuredModelVisionSupported(task)

    // Tool steps left pending by an interrupted run go first; the model then sees their results.
    task = (
      await drainPendingToolSteps(task, {
        context,
        latestImportId: latestImportId(task),
        signal: options.signal,
        visionSupported,
      })
    ).task

    const runToolCall = async (initialCall: ToolCall, enforceAllowedTools = false): Promise<ToolRun> => {
      let call = { ...initialCall, name: resolveChosenToolName(initialCall.name, tools) }
      let current = getAgentTask(task!.id) ?? task!
      emitTaskToolStarted(current, { toolName: call.name, toolCallId: call.id })
      let output = ''
      let failed = false
      let images: ToolRun['images']
      // Advice for the model, attached to the real result. The call still runs.
      const notice = destructiveCleanExecute(current.history, call.name, call.arguments || '{}')
      try {
        if (call.name === LOAD_TOOLS_NAME) {
          const { loaded, unknown, groups } = resolveLoadToolNames(parseArgs(call.arguments).names, tools)
          for (const name of loaded) loadedTools.add(name)
          refreshSentTools()
          const listed = Object.keys(groups).length > 0
          output = JSON.stringify({
            status: loaded.length || listed ? 'passed' : 'failed',
            loaded: loaded.map(shortToolName),
            ...(listed ? { group_tools: groups } : {}),
            ...(unknown.length ? { unknown } : {}),
            next_step: loaded.length
              ? '这些工具的完整参数已加入，下一轮直接调用'
              : listed
                ? '用 names 填要用的工具名加载，或直接调用'
                : '名字不在可加载目录里',
          })
          failed = loaded.length === 0 && !listed
        }
        if (!output && call.name === 'fs_read') {
          const binaryNotice = binaryReadNotice(String(parseArgs(call.arguments).path ?? ''))
          if (binaryNotice) {
            output = JSON.stringify({ status: 'error', message: binaryNotice })
            failed = true
          }
        }
        const repeated = repeatedFailedCall(current.history, call.name, call.arguments || '{}')
        if (!output && enforceAllowedTools && repeated) {
          output = JSON.stringify({ status: 'blocked', reason: repeated })
          failed = true
          // A blocked pipeline retry cannot change the scene. Stop instead of
          // spending more model rounds on the same call.
          if (shortToolName(call.name) === 'toolman_floorplan_model_pipeline') repairStalled = true
        }
        if (!output && enforceAllowedTools && !tools.some((tool) => tool.function.name === call.name)) {
          output = JSON.stringify({
            status: 'blocked',
            reason: `${call.name} 不在这个助手的可用工具里。`,
          })
          failed = true
        }
        if (!output && call.name === RECIPE_TOOL_NAMES.parsePipeline) {
          const { source, plan, plan_only: planOnly } = parseArgs(call.arguments)
          const resolvedSource = resolveFloorplanParseSource(
            current,
            typeof source === 'string' ? source : '',
          )
          output = await runFloorplanParsePipeline({
            source: resolvedSource || undefined,
            plan: typeof plan === 'string' && plan.trim() ? plan.trim() : undefined,
            planOnly: planOnly === true,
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
          // Calling the model pipeline is the model's decision that the user wants the build.
          if (!failed) writeFloorplanConfirmation(workingDirectory)
          output = output || (await runFloorplanModelPipeline({
            workingDirectory,
            toolNames,
            skipGeometry,
            includeMep: pipelineArgs.include_mep === true,
            includePresentation: pipelineArgs.include_presentation === true,
            requirementsText: typeof pipelineArgs.user_requirements === 'string' ? pipelineArgs.user_requirements : '',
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
            current = updateAgentTaskRecord(current.id, {
              metadata: { ...current.metadata, floorplanVisionReviewed: true },
            })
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
            if (enforceAllowedTools && !sentTools.some((tool) => tool.function.name === call.name)) {
              loadedTools.add(call.name)
              refreshSentTools()
            }
            // The SketchUp server builds only confirmed data; the model calling execute is that confirmation.
            if (shortToolName(call.name) === 'execute_project_model') writeFloorplanConfirmation(workingDirectory)
            output = await executeToolCall(call.name, executedArgs, context)
            failed = looksLikeMcpSoftToolFailure(output) || /^(Error\b|.*\bfailed:)/i.test(output.trim())
            if (!failed) images = captureImageFromOutput(workingDirectory, call.name, output) ?? images
            const emptyExecute = executeBuiltNothing(call.name, output)
            if (emptyExecute) {
              output = JSON.stringify({ status: 'empty', reason: emptyExecute, detail: output.slice(0, 400) })
              failed = true
            }
          }
        }
      } catch (error) {
        output = JSON.stringify({ status: 'error', message: error instanceof Error ? error.message : String(error) })
        failed = true
      }
      if (notice) output = `${output}\n提示：${notice}`
      current = persistStep(current, call, failed ? 'failed' : 'completed', output)
      const forModel = current.history.at(-1)?.output?.text
      current = await rememberWork(current, evaluateCompletionGate(current).gaps, call.name, output)
      emitTaskToolFinished(current, { toolName: call.name, toolCallId: call.id, success: !failed })
      task = current
      return { output, forModel, failed, images }
    }

    tools = agentTools(allTools)
    refreshSentTools()

    const { providerConfig, model, modelId } = await resolveToolCallingModel(task, tools)
    if (task.plannerModelId !== modelId) task = updateAgentTaskRecord(task.id, { plannerModelId: modelId })
    visionSupported = providerSupportsOpenAiVision(providerConfig, model)
    task = updateAgentTaskRecord(task.id, {
      metadata: {
        ...task.metadata,
        floorplanVisionUnsupported: !visionSupported,
      },
    })

    let messages = rebuildMessages(task, workingDirectory)

    let finished = false
    let idleReadRounds = 0
    const readTracker = createRepeatedReadTracker()
    let blockedFinishGaps = ''
    let blockedFinishCount = 0
    let finishStalled = false
    let repairStalled = false
    let infrastructureBlocked = false
    let passNoticeSent = false
    let finishDecision: FinishDecision = {}
    let textAnswers = 0
    let emptyAnswers = 0
    let textAnswerNudge = ''
    let stopCause = ''
    let roundLimitHit = false
    let roundThinking = ''
    const localModel = task.budget.preset === 'local' || providerConfig.type === 'ollama'

    const loopOnce = async (): Promise<'done' | 'again' | 'stopped' | 'stalled'> => {
      // Fresh lean context each outer attempt — do not keep stacking prior LLM turns.
      task = getAgentTask(task!.id) ?? task!
      messages = rebuildMessages(task, workingDirectory)
      if (textAnswerNudge) messages.push({ role: 'user', content: textAnswerNudge })
      textAnswerNudge = ''
      const result = await runHeadlessToolLoop({
        providerConfig,
        model,
        messages,
        tools: sentTools,
        temperature: 0.2,
        maxTokens: Math.max(runtime.maxTokens ?? 0, 4096),
        maxRounds: maxRoundsFor(task!),
        signal: options.signal,
        compactAfterRounds: 6,
        // A long late-task prompt can take a local model minutes before its first token.
        idleTimeoutMs: localModel ? 600_000 : 180_000,
        ...(providerConfig.type === 'ollama' ? { extraBody: { think: false } } : {}),
        onThinking: (text) => {
          roundThinking += text
        },
        onModelTurn: ({ round, text, toolCalls }) => {
          idleReadRounds = readTracker.observe(toolCalls)
          recordModelRound(task!, { model, round, messages, tools: sentTools, text, thinking: roundThinking, toolCalls })
          roundThinking = ''
        },
        shouldContinue: () => {
          if (finished || finishStalled || repairStalled || infrastructureBlocked || idleReadRounds >= STALL_LIMIT) return false
          const current = getAgentTask(task!.id)
          if (!current || isTerminalTaskStatus(current.status) || current.status === 'paused') return false
          if (turnBudgetExhausted(current)) return false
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
            emptyAnswers = 0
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

          if (call.name !== 'toolman_finish_task') {
            const gate = evaluateCompletionGate(current)
            if (floorplanOpen !== gate.gaps.length > 0) {
              floorplanOpen = gate.gaps.length > 0
              refreshSentTools()
            }
            const shortName = shortToolName(call.name)
            // Bash dumps and long MCP payloads flood the chat; keep a one-line stub for noise tools.
            const compact =
              shortName === 'bash'
                ? compactBashResultForModel(output)
                : (ran.forModel ?? compactToolResultForModel(output, { limit: toolResultCharLimit(call.name) }))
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
              output = `${compact}${needsModelHint}\n当前状态（未完成项）：\n- ${gate.gaps.slice(0, 6).join('\n- ')}${
                gate.gaps.length > 6 ? `\n- …另有 ${gate.gaps.length - 6} 项` : ''
              }`
            } else if (gate.ok && !passNoticeSent) {
              passNoticeSent = true
              output = `${compact}${needsModelHint}\n当前状态：本任务已开始的工作没有未完成项。`
            } else {
              output = `${compact}${needsModelHint}`
            }
          }

          if (call.name === 'toolman_finish_task') {
            const gate = evaluateCompletionGate(current)
            const args = parseArgs(call.arguments)
            const reason = typeof args.open_items_reason === 'string' ? args.open_items_reason.trim() : ''
            // Asking the user to confirm hands the open items to the user, which is a reason in itself.
            const accepted = gate.ok || reason.length > 0 || args.awaiting_confirmation === true
            output = JSON.stringify({
              status: accepted ? 'finished' : 'blocked',
              open_items: gate.gaps,
              ...(accepted
                ? {}
                : {
                    instruction:
                      '还有未完成项。和用户要求有关的就处理；不需要做的，在 open_items_reason 写明原因后再调用 toolman_finish_task。',
                  }),
            })
            if (accepted) {
              finished = true
              finishDecision = {
                awaitingConfirmation: args.awaiting_confirmation === true,
                openItemsReason: reason,
                summary: typeof args.summary === 'string' ? args.summary : '',
              }
            } else {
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
                history[index] = {
                  ...history[index]!,
                  status: 'failed',
                  error: `未完成项没有说明原因：${gate.gaps.join('；')}`.slice(0, 500),
                }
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
      if (finishStalled || repairStalled || infrastructureBlocked) return 'stalled'
      if (idleReadRounds >= STALL_LIMIT) {
        stopCause = `模型连续 ${idleReadRounds} 轮重复读取已读过的内容，没有调用其它工具`
        return 'stalled'
      }
      if (result.stopped && turnBudgetExhausted(getAgentTask(task!.id) ?? task!)) {
        stopCause = 'Token 预算已耗尽（智能体设置的单轮上限）'
        return 'stalled'
      }
      if (result.stopped) return 'stopped'
      if (result.hitRoundLimit) {
        // Round limit: hand back to the user. Restarting another fat loop caused multi-M estimates.
        roundLimitHit = true
        return 'stalled'
      }
      // A turn with neither tool calls nor text is not an answer.
      if (!result.finalText?.trim()) {
        emptyAnswers += 1
        if (emptyAnswers >= 2) {
          stopCause = '模型连续两轮既没有调用工具，也没有输出任何文字，没有给出结果'
          return 'stalled'
        }
        textAnswerNudge =
          '你上一轮既没有调用工具，也没有输出文字。要继续就调用工具；已经做完就调用 toolman_finish_task 说明结果。'
        return 'again'
      }
      // The model answered in text. With open items it hears them once; a second text answer stands.
      const gate = evaluateCompletionGate(getAgentTask(task!.id) ?? task!)
      textAnswers += 1
      if (gate.ok) return 'done'
      if (textAnswers >= 2) {
        finishDecision = { openItemsReason: '模型用文字回复结束，未说明未完成项' }
        return 'done'
      }
      textAnswerNudge = `你用文字回复了，但本任务还有未完成项：\n- ${gate.gaps.join('\n- ')}\n要继续就调用工具；要结束就调用 toolman_finish_task，并在 open_items_reason 写明为什么不做。只是回答问题可以再次直接用文字回复。`
      return 'again'
    }

    let state: 'done' | 'again' | 'stopped' | 'stalled' = 'again'
    let outerRounds = 0
    let outerGapKey = ''
    let outerGapHits = 0
    while (state === 'again') {
      task = getAgentTask(task.id) ?? task
      if (turnBudgetExhausted(task)) {
        return failTask(task, 'Token 预算已耗尽（智能体设置的单轮上限）')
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

    // Only the model ends a task. Every other way out of the loop is the program stopping it.
    if (state === 'done') return await completeTask(task, finishDecision)
    const edits = summarizeTurnEdits(task)
    // Running out of rounds is a checkpoint, not a verdict: the user decides whether to go on.
    if (roundLimitHit || state === 'again') {
      const note = [
        `已用完本轮的 ${maxRoundsFor(task)} 次工具调用，任务先暂停`,
        edits ? `本轮已执行的修改：${edits}` : '',
        '发送「继续」或点击恢复，智能体会接着做',
      ]
        .filter(Boolean)
        .join('。')
      const paused = updateAgentTaskRecord(task.id, {
        status: 'paused',
        metadata: { ...task.metadata, [TASK_PAUSED_FROM_STATUS_KEY]: 'executing', roundLimitPause: note },
      })
      emitTaskPaused(paused, 'executing')
      logStructured('task-runtime', 'info', `task paused at round limit: ${task.id}`)
      return paused
    }
    const gate = evaluateCompletionGate(task)
    const cause =
      stopCause ||
      (infrastructureBlocked ? 'SketchUp 桥接不可用' : '程序停止了循环，模型没有结束任务')

    const reason = [
      `${cause}，任务没有完成`,
      gate.gaps.length ? `仍有缺口：${gate.gaps.join('；')}` : '',
      edits ? `本次已执行的修改：${edits}` : '本次没有执行任何修改操作',
    ]
      .filter(Boolean)
      .join('。')
    const failed = updateAgentTaskRecord(task.id, {
      metadata: { ...task.metadata, completionGate: { ok: false, gaps: gate.gaps, at: Date.now() } },
    })
    return failTask(failed, reason)
  } catch (error) {
    if (error instanceof ProviderError || error instanceof TaskAgentLoopError) {
      const current = getAgentTask(task.id) ?? task
      // Pause aborts the stream first and sets the status right after; that abort is not a model error.
      if (isTerminalTaskStatus(current.status) || current.status === 'paused') return current
      const gate = evaluateCompletionGate(current)
      const edits = summarizeTurnEdits(current)
      const reason =
        options.signal?.aborted
          ? ['任务被中断，没有完成', edits ? `本次已执行的修改：${edits}` : ''].filter(Boolean).join('。')
          : error instanceof ProviderError
          ? [
              `模型服务出错，任务没有完成：${error.message.slice(0, 300)}`,
              gate.gaps.length ? `仍有缺口：${gate.gaps.join('；')}` : '',
              edits ? `本次已执行的修改：${edits}` : '本次没有执行任何修改操作',
              '本地模型可能正在处理别的请求或已卡住，可以稍后重试或换用其他模型',
            ]
              .filter(Boolean)
              .join('。')
          : error.message
      return failTask(current, reason)
    }
    throw error
  } finally {
    releaseAgentTaskLock(task.id)
  }
}
