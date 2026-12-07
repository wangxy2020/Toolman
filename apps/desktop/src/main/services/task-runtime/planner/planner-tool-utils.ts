import { isAbsolute, relative, resolve } from 'node:path'

import { getDefaultMcpServerIds } from '@toolman/shared'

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

const REMOTE_SERVER_PLANNER_TOOLS: Record<string, string[]> = {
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
    'create_box',
    'create_wall',
    'create_rectangular_room',
    'execute_bridge_operation_batch',
    'create_face',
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
  ],
}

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
}

const PATH_ARG_KEYS = ['path', 'filePath', 'file_path', 'cwd', 'directory', 'dir'] as const

function parseToolArgs(argsJson: string): Record<string, unknown> {
  return JSON.parse(argsJson) as Record<string, unknown>
}

function stringifyToolArgs(args: Record<string, unknown>): string {
  return JSON.stringify(args)
}

function addToolName(names: Set<string>, toolName: string): void {
  const trimmed = toolName.trim()
  if (!trimmed) return
  names.add(trimmed)
}

function addRemoteServerPlannerTools(names: Set<string>, serverId: string): void {
  const known = REMOTE_SERVER_PLANNER_TOOLS[serverId]
  if (!known) return
  for (const toolName of known) {
    addToolName(names, encodeMcpToolName(serverId, toolName))
  }
}

export function listPlannerToolNamesForTask(
  task: Pick<AgentTask, 'assistantId' | 'workspaceId' | 'id' | 'workspaceRoot'>,
): string[] {
  const cached = getCachedPlannerToolNames(task)
  if (cached && cached.length > 0) {
    return cached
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
      if (!active?.connected) continue
      addRemoteServerPlannerTools(names, serverId)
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

export function buildPlannerAvailableToolsHint(task: Pick<AgentTask, 'assistantId' | 'workspaceId' | 'id' | 'workspaceRoot'>): string {
  const allowedTools = listPlannerToolNamesForTask(task)
  const workingDirectory = resolveTaskToolWorkingDirectory(task)
  const assistant = task.assistantId ? getAssistantRow(task.assistantId) : null
  const runtime = parseAssistantRuntime(assistant, task.workspaceId)
  const skillsHint = buildSkillsSystemHint(runtime.skillIds, { compact: true })
  const hasExcelMcp = allowedTools.some((name) => /read_excel|review_excel/i.test(name))
  const hasSketchUpMcp = allowedTools.some((name) => /sketchup-mcp-server/i.test(name))

  return [
    '允许的工具名（禁止使用未列出的名称，如 web_search、create_file）：',
    allowedTools.map((item) => `- ${item}`).join('\n'),
    `智能体工作目录：${workingDirectory}`,
    ...(skillsHint ? [`已挂载技能：\n${skillsHint}`] : []),
    '输出文件请保存到智能体工作目录或其子目录（用户可见），不要写入 .toolman/tasks 等内部目录。',
    hasExcelMcp
      ? 'Excel 统计/价格表类任务：优先用 mcp__excel-mcp-server__read_excel 读取数据，再用 fs_write 写 summary_report.csv；不要用手写 bash/openpyxl 替代 MCP。'
      : '目录表任务请用单步 bash 自包含完成；若拆成 fs_list + fs_write，write 的 content 可写表头或使用 {{PREV_STEP_OUTPUT}} 占位，执行器会自动注入上一步结果。',
    hasSketchUpMcp
      ? [
          'SketchUp/室内建模（强制快路径）：',
          '1) 有项目目录时优先 mcp__sketchup-mcp-server__build_and_execute_rectangular_space（内部写 design_model 并一次落模）；',
          '2) 无项目时用 create_rectangular_room；',
          '3) 复杂户型：init_design_project → set_project_space/墙体 → execute_project_model；',
          '禁止把四面墙拆成多步 create_wall，禁止每步 get_scene_info。',
        ].join(' ')
      : '',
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
    const allowed = listPlannerToolNamesForTask(task)
    if (allowed.length > 0) {
      normalizedName = resolvePlannerToolNameAgainstAllowed(toolName, allowed)
    }
  } catch {
    // Assistant/DB unavailable in unit tests — keep alias normalization only.
  }
  const workingDirectory = resolveTaskToolWorkingDirectory(task)
  let args: Record<string, unknown>
  try {
    args = parseToolArgs(argsJson)
  } catch {
    throw new Error(`工具 ${toolName} 的参数不是合法 JSON`)
  }

  const normalizedArgs = normalizePlannerToolArgs(normalizedName, args, workingDirectory)
  return {
    toolName: normalizedName,
    argsJson: stringifyToolArgs(normalizedArgs),
  }
}

export function isUnsupportedPlannerTool(
  toolName: string,
  task?: Pick<AgentTask, 'assistantId' | 'workspaceId' | 'id' | 'workspaceRoot'>,
): boolean {
  if (task) {
    const allowed = listPlannerToolNamesForTask(task)
    const resolved = resolvePlannerToolNameAgainstAllowed(toolName, allowed)
    return !allowed.includes(resolved)
  }

  const normalized = normalizePlannerToolName(toolName)
  if (normalized.startsWith('mcp__')) return false
  if ([...CORE_PLANNER_TOOLS, ...OPTIONAL_PLANNER_TOOLS].includes(normalized as (typeof CORE_PLANNER_TOOLS)[number])) {
    return false
  }
  if (normalized === 'brave_web_search' || normalized === 'brave_local_search') return false
  return true
}
