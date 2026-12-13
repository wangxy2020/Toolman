import { isAbsolute, relative, resolve } from 'node:path'

import { getDefaultMcpServerIds, parseToolArgsJsonLenient, repairToolArgsJson } from '@toolman/shared'

import { encodeMcpToolName } from '../../mcp-tool-utils'
import { getAssistantRow } from '../../assistant.service'
import { parseAssistantRuntime } from '../../agent-runtime'
import { buildSkillsSystemHint } from '../../agent-runtime.service'
import { getMcpServer } from '../../mcp-server-config.service'
import { getMcpClientState } from '../../mcp-client-manager.service'
import { BUILTIN_MCP_TOOL_DEFS } from '../../tool-registry/builtin-mcp-defs'
import { resolveTaskToolWorkingDirectory } from '../task-workspace.service'
import { getCachedPlannerToolNames } from '../task-runtime-tool-context'
import type { AgentTask } from '@toolman/shared'

const CORE_PLANNER_TOOLS = [
  'fs_list',
  'fs_read',
  'fs_write',
  'fs_edit',
  'fs_glob',
  'fs_grep',
  'fs_delete',
  'bash',
  'sql_query',
  'sql_list_tables',
  'http_fetch',
] as const

const OPTIONAL_PLANNER_TOOLS = ['agent_task_list'] as const

export const REMOTE_SERVER_PLANNER_TOOLS: Record<string, string[]> = {
  'excel-mcp-server': [
    'read_excel',
    'review_excel',
    'inspect_excel',
    'modify_excel_cells',
    'highlight_excel_cells',
    'apply_excel_changes',
  ],
  'brave-search': ['brave_web_search', 'brave_local_search'],
  'sketchup-mcp-server': [
    'get_bridge_info',
    'get_scene_info',
    'get_selection_info',
    'launch_sketchup_bridge',
    'create_box',
    'create_wall',
    'create_rectangular_room',
    'execute_bridge_operation_batch',
    'create_face',
    'create_line',
    'push_pull',
    'create_door',
    'create_window',
    'create_stairs',
    'move_entity',
    'rotate_entity',
    'scale_entity',
    'apply_material',
    'set_camera_view',
    'capture_design',
    // Batch / project path — prefer over many primitive create_wall steps
    'init_design_project',
    'build_and_execute_rectangular_space',
    'set_project_space',
    'plan_project_execution',
    'execute_project_model',
    'plan_bathroom',
    'execute_bathroom_plan',
    // CAD / floorplan import → design_model → SketchUp
    'get_project_state',
    'prepare_import_source',
    'register_import_source',
    'extract_floorplan_source',
    'import_source_pipeline',
    'import_floorplan_to_model',
    'generate_source_interpretation',
    'get_import_summary',
    'list_import_sessions',
    'record_import_stage_timing',
    'review_import_stages',
    'review_imported_boundary_coverage',
    'repair_imported_boundary_coverage',
    'review_imported_wall_space_consistency',
    'repair_imported_shell_overreach',
    'record_import_correction',
    'merge_sheet_into_design_model',
    'apply_design_model_correction',
    'organize_project_entities',
    'place_parsed_furniture',
    'list_project_components',
    'search_components',
    'search_local_library',
    'place_component',
    'place_lighting',
    'add_component_instance',
    'add_component_instance_semantic',
    'add_component_instance_relative',
    'execute_component_instance',
    'save_sketchup_model',
    'copy_entity',
    'query_entities',
    'resolve_entities',
    'rename_entity',
    'delete_entity',
    'set_layer',
    'create_group',
    'measure_clearance',
    // Import repair / evidence (trunk)
    'validate_import_source_constraints',
    'review_model_against_import_source',
    'rescale_imported_model',
    'normalize_imported_wall_alignment',
    'repair_imported_corner_notch',
    'repair_imported_region',
  ],
}

/** Tools never allowed on branch-only SketchUp edits (must not invent import pipelines). */
export const SKETCHUP_BRANCH_FORBIDDEN_TOOLS = [
  'prepare_import_source',
  'register_import_source',
  'extract_floorplan_source',
  'import_source_pipeline',
  'import_floorplan_to_model',
  'review_import_stages',
  'validate_import_source_constraints',
  'review_model_against_import_source',
  'rescale_imported_model',
  'normalize_imported_wall_alignment',
  'repair_imported_corner_notch',
  'repair_imported_region',
  'generate_source_interpretation',
  'get_import_summary',
  'list_import_sessions',
  'record_import_stage_timing',
  'review_imported_boundary_coverage',
  'repair_imported_boundary_coverage',
  'review_imported_wall_space_consistency',
  'repair_imported_shell_overreach',
  'record_import_correction',
  'merge_sheet_into_design_model',
  'apply_design_model_correction',
  'init_design_project',
  'execute_project_model',
  'build_and_execute_rectangular_space',
] as const

/** Short names exposed when planning a branch-only SketchUp tweak. */
export const SKETCHUP_BRANCH_PHASE_TOOLS = [
  'get_selection_info',
  'get_scene_info',
  'query_entities',
  'resolve_entities',
  'move_entity',
  'rotate_entity',
  'scale_entity',
  'copy_entity',
  'apply_material',
  'rename_entity',
  'delete_entity',
  'set_layer',
  'create_group',
  'create_box',
  'create_face',
  'create_line',
  'push_pull',
  'create_wall',
  'create_door',
  'create_window',
  'create_stairs',
  'search_components',
  'place_component',
  'place_lighting',
  'measure_clearance',
  'organize_project_entities',
  'execute_bridge_operation_batch',
] as const

/** Short names by trunk phase key (for planner/reflection hints only). */
export const SKETCHUP_TRUNK_PHASE_TOOLS: Record<string, readonly string[]> = {
  bridge: ['get_bridge_info', 'launch_sketchup_bridge'],
  inventory: ['get_bridge_info', 'get_project_state'],
  import: [
    'import_source_pipeline',
    'import_floorplan_to_model',
    'generate_source_interpretation',
    'get_import_summary',
    'list_import_sessions',
    'record_import_stage_timing',
    'review_import_stages',
    'prepare_import_source',
    'extract_floorplan_source',
    'validate_import_source_constraints',
    'review_model_against_import_source',
    'rescale_imported_model',
    'normalize_imported_wall_alignment',
    'repair_imported_corner_notch',
    'repair_imported_region',
    'review_imported_boundary_coverage',
    'repair_imported_boundary_coverage',
    'review_imported_wall_space_consistency',
    'repair_imported_shell_overreach',
    'record_import_correction',
    'merge_sheet_into_design_model',
    'apply_design_model_correction',
    'add_component_instance_semantic',
    'add_component_instance_relative',
  ],
  shell: [
    'build_and_execute_rectangular_space',
    'create_rectangular_room',
    'execute_project_model',
    'init_design_project',
    'set_project_space',
  ],
  organize: ['organize_project_entities', 'list_project_components'],
  scene: ['get_scene_info', 'set_camera_view'],
  capture: ['capture_design', 'save_sketchup_model'],
  fitout: [
    'place_component',
    'add_component_instance_semantic',
    'list_project_components',
    'apply_material',
  ],
}

/** Safe fallback when LLM emits skill/product id as toolName — never invent a room shell. */
const SKETCHUP_SAFE_FALLBACK_TOOL = encodeMcpToolName('sketchup-mcp-server', 'get_bridge_info')

const TOOL_NAME_ALIASES: Record<string, string> = {
  web_search: 'brave_web_search',
  create_file: 'fs_write',
  write_file: 'fs_write',
  read_file: 'fs_read',
  list_files: 'fs_list',
  list_dir: 'fs_list',
  glob: 'fs_glob',
  grep: 'fs_grep',
  read_excel: encodeMcpToolName('excel-mcp-server', 'read_excel'),
  review_excel: encodeMcpToolName('excel-mcp-server', 'review_excel'),
  modify_excel_cells: encodeMcpToolName('excel-mcp-server', 'modify_excel_cells'),
  // Skill / product id often hallucinated as a tool name — diagnose bridge, do NOT force room shell.
  sketchup: SKETCHUP_SAFE_FALLBACK_TOOL,
  sketchup_mcp: SKETCHUP_SAFE_FALLBACK_TOOL,
  'sketchup-mcp': SKETCHUP_SAFE_FALLBACK_TOOL,
  'sketchup-mcp-server': SKETCHUP_SAFE_FALLBACK_TOOL,
  su: SKETCHUP_SAFE_FALLBACK_TOOL,
}

const PATH_ARG_KEYS = [
  'path',
  'filePath',
  'file_path',
  'source_path',
  'source_file',
  'output_path',
  'cwd',
  'directory',
  'dir',
  'project_path',
] as const

/** SketchUp project tools that require project_path (LLM often sends {}). */
const SKETCHUP_PROJECT_PATH_TOOLS = new Set([
  'list_project_components',
  'organize_project_entities',
  'execute_project_model',
  'import_source_pipeline',
  'import_floorplan_to_model',
  'merge_sheet_into_design_model',
  'apply_design_model_correction',
  'init_design_project',
  'get_project_state',
  'plan_project_execution',
  'prepare_import_source',
  'register_import_source',
  'extract_floorplan_source',
  'review_import_stages',
  'build_and_execute_rectangular_space',
  'set_project_space',
  'plan_bathroom',
  'execute_bathroom_plan',
  'save_sketchup_model',
  'place_parsed_furniture',
])

function parseToolArgs(argsJson: string): Record<string, unknown> {
  return parseToolArgsJsonLenient(argsJson)
}

function stringifyToolArgs(args: Record<string, unknown>): string {
  return JSON.stringify(args)
}

function addToolName(names: Set<string>, toolName: string): void {
  const trimmed = toolName.trim()
  if (!trimmed) return
  names.add(trimmed)
}

function addRemoteServerPlannerTools(
  names: Set<string>,
  serverId: string,
  liveToolNames: readonly string[] = [],
): void {
  // The server's own listTools result is the source of truth; the static list only
  // fills in when that result is not available yet.
  const known = liveToolNames.length > 0 ? liveToolNames : (REMOTE_SERVER_PLANNER_TOOLS[serverId] ?? [])
  for (const toolName of known) {
    addToolName(names, encodeMcpToolName(serverId, toolName))
  }
}

const SKETCHUP_HINT_ALLOW = new Set(REMOTE_SERVER_PLANNER_TOOLS['sketchup-mcp-server'] ?? [])

export type PlannerToolHintPhase = 'branch' | 'trunk' | string

/**
 * Planner/reflection hint surface for a SketchUp phase.
 * Execution may still use the full connected MCP catalog.
 */
export function listPlannerToolsForPhase(phase: PlannerToolHintPhase): string[] {
  if (phase === 'branch') {
    return SKETCHUP_BRANCH_PHASE_TOOLS.map((short) => encodeMcpToolName('sketchup-mcp-server', short))
  }
  if (phase === 'trunk') {
    const shorts = new Set<string>()
    for (const list of Object.values(SKETCHUP_TRUNK_PHASE_TOOLS)) {
      for (const short of list) shorts.add(short)
    }
    return [...shorts].map((short) => encodeMcpToolName('sketchup-mcp-server', short))
  }
  const keyed = SKETCHUP_TRUNK_PHASE_TOOLS[phase]
  if (keyed) {
    return keyed.map((short) => encodeMcpToolName('sketchup-mcp-server', short))
  }
  return listPlannerToolsForPhase('trunk')
}

function filterSketchUpNamesToPhase(toolNames: string[], phase: PlannerToolHintPhase): string[] {
  const allowedShort = new Set(
    listPlannerToolsForPhase(phase).map((name) => shortToolName(name)),
  )
  const sketchup = toolNames.filter((name) => name.includes('sketchup-mcp-server'))
  const others = toolNames.filter((name) => !name.includes('sketchup-mcp-server'))
  const kept = sketchup.filter((name) => allowedShort.has(shortToolName(name)))
  return [...others, ...kept]
}

/** Cap MCP tool dump in planner/reflection prompts (full catalog burns huge tokens). */
export function compactPlannerToolNamesForHint(toolNames: string[]): string[] {
  const sketchup = toolNames.filter((name) => name.includes('sketchup-mcp-server'))
  if (sketchup.length <= 28) return toolNames
  const keptSketchUp = sketchup.filter((name) => {
    const short = name.includes('__') ? (name.split('__').pop() ?? name) : name
    return SKETCHUP_HINT_ALLOW.has(short)
  })
  const others = toolNames.filter((name) => !name.includes('sketchup-mcp-server'))
  return [...others, ...keptSketchUp]
}

/** Short hint list for the planner model. Not for deciding whether a step may run. */
export function listPlannerToolNamesForTask(
  task: Pick<AgentTask, 'assistantId' | 'workspaceId' | 'id' | 'workspaceRoot'>,
): string[] {
  return compactPlannerToolNamesForHint(listAvailableToolNamesForTask(task))
}

/**
 * Every tool the task's assistant can actually call: the prepared runtime surface,
 * else connected servers' own tool lists. Steps are checked against this list.
 */
export function listAvailableToolNamesForTask(
  task: Pick<AgentTask, 'assistantId' | 'workspaceId' | 'id' | 'workspaceRoot'>,
): string[] {
  const cached = getCachedPlannerToolNames(task)
  if (cached && cached.length > 0) {
    return [...cached]
  }

  const names = new Set<string>()
  const assistant = task.assistantId ? getAssistantRow(task.assistantId) : null
  const runtime = parseAssistantRuntime(assistant, task.workspaceId)
  const serverIds =
    runtime.mcpServerIds.length > 0 ? runtime.mcpServerIds : [...getDefaultMcpServerIds()]

  let hasFilesystemTools = false

  for (const serverId of serverIds) {
    const config = getMcpServer(serverId)
    if (!config?.enabled) continue

    if (config.type === 'builtin') {
      const builtinId = config.builtinId ?? serverId
      const defs = BUILTIN_MCP_TOOL_DEFS[builtinId] ?? []
      for (const def of defs) {
        addToolName(names, def.function.name)
      }
      if (builtinId === 'filesystem') {
        hasFilesystemTools = true
      }
      continue
    }

    if (config.type === 'stdio' || config.type === 'sse' || config.type === 'streamableHttp') {
      const active = getMcpClientState(serverId)
      // Not connected yet is not "has no tools": keep the known list so steps are not
      // rejected; the executor connects and reports a real error if the call fails.
      addRemoteServerPlannerTools(names, serverId, active?.connected ? (active.toolNames ?? []) : [])
    }
  }

  if (hasFilesystemTools || names.size === 0) {
    for (const toolName of CORE_PLANNER_TOOLS) {
      addToolName(names, toolName)
    }
  }

  for (const toolName of OPTIONAL_PLANNER_TOOLS) {
    addToolName(names, toolName)
  }

  return [...names].sort()
}

export function normalizePlannerToolName(toolName: string): string {
  const trimmed = toolName.trim()
  if (!trimmed) return trimmed
  const lower = trimmed.toLowerCase()
  if (TOOL_NAME_ALIASES[lower]) {
    return TOOL_NAME_ALIASES[lower]
  }
  if (trimmed.startsWith('mcp__')) {
    return trimmed
  }
  return trimmed
}

function shortToolName(toolName: string): string {
  if (!toolName.includes('__')) return toolName
  return toolName.split('__').pop() ?? toolName
}

const SKETCHUP_HALLUCINATION_NAMES = new Set([
  'sketchup',
  'sketchup_mcp',
  'sketchup-mcp',
  'sketchup-mcp-server',
  'su',
])

const SKETCHUP_PREFERRED_SHORT_NAMES = [
  'get_bridge_info',
  'get_scene_info',
  'create_box',
  'create_wall',
  'place_component',
  'import_source_pipeline',
  'build_and_execute_rectangular_space',
  'create_rectangular_room',
  'execute_project_model',
] as const

function pickPreferredSketchUpTool(allowed: string[]): string | null {
  for (const short of SKETCHUP_PREFERRED_SHORT_NAMES) {
    const match = allowed.find(
      (name) => name.includes('sketchup-mcp-server') && shortToolName(name) === short,
    )
    if (match) return match
  }
  return allowed.find((name) => name.includes('sketchup-mcp-server')) ?? null
}

/** Map short/hallucinated names onto the single matching allowed MCP tool name. */
export function resolvePlannerToolNameAgainstAllowed(
  toolName: string,
  allowed: string[],
): string {
  const normalized = normalizePlannerToolName(toolName)
  if (allowed.includes(normalized)) return normalized

  const short = shortToolName(normalized)
  const matches = allowed.filter((name) => shortToolName(name) === short)
  if (matches.length === 1) return matches[0]!
  if (matches.length > 1) {
    const sketchup = matches.find((name) => name.includes('sketchup-mcp-server'))
    if (sketchup) return sketchup
  }

  // Bare skill/product id "sketchup" → first preferred SketchUp MCP tool still allowed.
  if (SKETCHUP_HALLUCINATION_NAMES.has(short.toLowerCase()) || SKETCHUP_HALLUCINATION_NAMES.has(toolName.trim().toLowerCase())) {
    const preferred = pickPreferredSketchUpTool(allowed)
    if (preferred) return preferred
  }

  return normalized
}

function asFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

function asXyz(value: unknown): [number, number, number] | undefined {
  if (!Array.isArray(value) || value.length < 3) return undefined
  const x = asFiniteNumber(value[0])
  const y = asFiniteNumber(value[1])
  const z = asFiniteNumber(value[2])
  if (x === undefined || y === undefined || z === undefined) return undefined
  return [x, y, z]
}

/** Rewrite common SketchUp MCP arg hallucinations into schema fields. */
export function rewriteSketchUpToolArgs(
  toolName: string,
  args: Record<string, unknown>,
): Record<string, unknown> {
  const shortName = shortToolName(toolName)
  const next = { ...args }

  if (shortName === 'execute_bridge_operation_batch') {
    if (
      (typeof next.operations_json !== 'string' || !next.operations_json.trim()) &&
      Array.isArray(next.operations)
    ) {
      next.operations_json = JSON.stringify(next.operations)
      delete next.operations
    }
  }

  if (shortName === 'create_box') {
    const corner = asXyz(next.position) ?? asXyz(next.corner)
    if (corner) {
      next.corner_x = corner[0]
      next.corner_y = corner[1]
      next.corner_z = corner[2]
      delete next.position
      delete next.corner
    }
  }

  if (shortName === 'create_wall') {
    const start = asXyz(next.start_point) ?? asXyz(next.start)
    const end = asXyz(next.end_point) ?? asXyz(next.end)
    if (start) {
      next.start_x = start[0]
      next.start_y = start[1]
      next.start_z = start[2]
      delete next.start_point
      delete next.start
    }
    if (end) {
      next.end_x = end[0]
      next.end_y = end[1]
      next.end_z = end[2]
      delete next.end_point
      delete next.end
    }
  }

  return next
}

function toPosixPath(value: string): string {
  return value.replace(/\\/g, '/')
}

function normalizePlannerPathArg(value: string, workingDirectory: string): string {
  const trimmed = value.trim()
  if (!trimmed || trimmed === '.') return trimmed

  const wd = resolve(workingDirectory)
  if (isAbsolute(trimmed)) {
    const rel = relative(wd, resolve(trimmed))
    if (!rel.startsWith('..') && !isAbsolute(rel)) {
      return toPosixPath(rel || '.')
    }
    if (trimmed.match(/^\/[^/]+$/)) {
      return trimmed.slice(1)
    }
    return toPosixPath(trimmed)
  }

  if (trimmed.startsWith('/')) {
    return trimmed.replace(/^\/+/, '')
  }

  return toPosixPath(trimmed)
}

export function normalizePlannerToolArgs(
  toolName: string,
  args: Record<string, unknown>,
  workingDirectory: string,
): Record<string, unknown> {
  const next = rewriteSketchUpToolArgs(toolName, { ...args })
  const shortName = shortToolName(toolName)

  // Inject task workspace as project_path when the planner omitted it.
  if (
    SKETCHUP_PROJECT_PATH_TOOLS.has(shortName) &&
    (typeof next.project_path !== 'string' || !String(next.project_path).trim())
  ) {
    next.project_path = workingDirectory.trim() || '.'
  }

  for (const key of PATH_ARG_KEYS) {
    const raw = next[key]
    if (typeof raw !== 'string') continue
    next[key] = normalizePlannerPathArg(raw, workingDirectory)
  }

  if (shortName === 'fs_write' || shortName === 'write_file' || toolName === 'create_file') {
    if (typeof next.path !== 'string' && typeof next.filePath === 'string') {
      next.path = next.filePath
      delete next.filePath
    }
    if (typeof next.content !== 'string' && typeof next.text === 'string') {
      next.content = next.text
      delete next.text
    }
  }

  if (shortName === 'read_excel' || shortName === 'review_excel') {
    if (typeof next.filePath !== 'string' && typeof next.path === 'string') {
      next.filePath = normalizePlannerPathArg(String(next.path), workingDirectory)
      delete next.path
    } else if (typeof next.filePath === 'string') {
      next.filePath = normalizePlannerPathArg(next.filePath, workingDirectory)
    }
  }

  return next
}

export function buildPlannerAvailableToolsHint(
  task: Pick<AgentTask, 'assistantId' | 'workspaceId' | 'id' | 'workspaceRoot' | 'metadata'>,
  options?: { phase?: PlannerToolHintPhase },
): string {
  const branchOnly = task.metadata?.branchOnlyEdit === true
  const phase: PlannerToolHintPhase =
    options?.phase ?? (branchOnly ? 'branch' : 'trunk')
  let allowedTools = listPlannerToolNamesForTask(task)
  if (allowedTools.some((name) => name.includes('sketchup-mcp-server'))) {
    allowedTools = filterSketchUpNamesToPhase(allowedTools, phase)
  }
  const workingDirectory = resolveTaskToolWorkingDirectory(task)
  const assistant = task.assistantId ? getAssistantRow(task.assistantId) : null
  const runtime = parseAssistantRuntime(assistant, task.workspaceId)
  const skillsHint = buildSkillsSystemHint(runtime.skillIds)
  const hasExcelMcp = allowedTools.some((name) => /read_excel|review_excel/i.test(name))
  const hasSketchUpMcp = allowedTools.some((name) => /sketchup-mcp-server/i.test(name))

  const sketchUpHint = !hasSketchUpMcp
    ? ''
    : phase === 'branch'
      ? [
          'SketchUp 分支微调：',
          '先 get_selection_info，再 move/rotate/scale/apply_material/organize；多操作优先 execute_bridge_operation_batch。',
          'entity_ids 可用 ["__SELECTION__"]。禁止空 {} 的 move_entity/place_component；place_component 必须带 component_name。',
        ].join(' ')
      : [
          'SketchUp：由模型自行选择工具与顺序（不要套固定 P1–P8）。',
          '路由：立方体/盒子→create_box；单墙→create_wall；门/窗→create_door/create_window；家具→search_components+place_component；灯→place_lighting；仅无图纸的「整房/矩形房间」才用 build_and_execute_rectangular_space。',
          '按图建模：先写 floorplan_parse_report.md。用户确认前禁止 execute_project_model、build_and_execute_rectangular_space、create_rectangular_room。',
          '常用：get_bridge_info / create_box / create_wall / create_line / push_pull / place_component / import_source_pipeline / organize_project_entities / get_scene_info。地面沿墙内轮廓用 create_line 画闭合线，再用 push_pull 拉伸厚度。',
          'place_component 必须含 component_name；禁止空 {}；禁止把 skill 名 sketchup/su 当 toolName；禁止用房间壳冒充立方体/单墙/家具。',
        ].join(' ')

  return [
    '允许的工具名（禁止使用未列出的名称，如 web_search、create_file）：',
    allowedTools.map((item) => `- ${item}`).join('\n'),
    `智能体工作目录：${workingDirectory}`,
    ...(skillsHint ? [`已挂载技能：\n${skillsHint}`] : []),
    '输出文件请保存到智能体工作目录或其子目录（用户可见），不要写入 .toolman/tasks 等内部目录。',
    hasExcelMcp
      ? 'Excel 统计/价格表类任务：优先用 mcp__excel-mcp-server__read_excel 读取数据，再用 fs_write 写 summary_report.csv；不要用手写 bash/openpyxl 替代 MCP。'
      : '目录表任务请用单步 bash 自包含完成；若拆成 fs_list + fs_write，write 的 content 可写表头或使用 {{PREV_STEP_OUTPUT}} 占位，执行器会自动注入上一步结果。',
    sketchUpHint,
    '路径参数请使用相对路径（如 "."、"子目录名"、"IPC_Payment_data/xxx.xlsx"），不要写 /test 这类根路径。',
  ]
    .filter(Boolean)
    .join('\n')
}

export function normalizePlannerToolStep(
  toolName: string,
  argsJson: string,
  task: Pick<AgentTask, 'assistantId' | 'workspaceId' | 'id' | 'workspaceRoot'>,
): { toolName: string; argsJson: string } {
  let normalizedName = normalizePlannerToolName(toolName)
  try {
    const allowed = listAvailableToolNamesForTask(task)
    if (allowed.length > 0) {
      normalizedName = resolvePlannerToolNameAgainstAllowed(toolName, allowed)
    }
  } catch {
    // Assistant/DB unavailable in unit tests — keep alias normalization only.
  }
  const workingDirectory = resolveTaskToolWorkingDirectory(task)
  // Lenient parse: LLM argsJson often has spaced paths / single quotes / trailing commas.
  const args = parseToolArgs(typeof argsJson === 'string' ? argsJson : repairToolArgsJson(argsJson))

  const normalizedArgs = normalizePlannerToolArgs(normalizedName, args, workingDirectory)
  return {
    toolName: normalizedName,
    argsJson: stringifyToolArgs(normalizedArgs),
  }
}

const SKETCHUP_BRANCH_FORBIDDEN_SET = new Set<string>(SKETCHUP_BRANCH_FORBIDDEN_TOOLS)

export function isUnsupportedPlannerTool(
  toolName: string,
  task?: Pick<AgentTask, 'assistantId' | 'workspaceId' | 'id' | 'workspaceRoot'> &
    Partial<Pick<AgentTask, 'metadata'>>,
): boolean {
  if (task) {
    const allowed = listAvailableToolNamesForTask(task)
    const resolved = resolvePlannerToolNameAgainstAllowed(toolName, allowed)
    if (!allowed.includes(resolved)) return true
    const short = resolved.includes('__') ? (resolved.split('__').pop() ?? resolved) : resolved
    return task.metadata?.branchOnlyEdit === true && SKETCHUP_BRANCH_FORBIDDEN_SET.has(short)
  }

  const normalized = normalizePlannerToolName(toolName)
  if (normalized.startsWith('mcp__')) return false
  if ([...CORE_PLANNER_TOOLS, ...OPTIONAL_PLANNER_TOOLS].includes(normalized as (typeof CORE_PLANNER_TOOLS)[number])) {
    return false
  }
  if (normalized === 'brave_web_search' || normalized === 'brave_local_search') return false
  return true
}
