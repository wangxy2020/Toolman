import type { ToolDefinition } from '@toolman/model-gateway'
import { getMcpServer } from '../mcp-server-config.service'
import { ensureMcpServersConnected, getMcpClientState } from '../mcp-client-manager.service'
import { encodeMcpToolName } from '../mcp-tool-utils'
import { BUILTIN_MCP_TOOL_DEFS } from './builtin-mcp-defs'
import {
  AUTONOMOUS_TASK_TOOL_DEFS,
  LOCAL_KNOWLEDGE_TOOL_DEFS,
  MEMORY_TOOL_DEFS,
  NOTES_TOOL_DEFS,
  PREAUTH_TOOL_DEFS,
} from './optional-tool-defs'
import type { ResolveToolOptions } from './types'

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Drops what pydantic adds without telling the model anything: `title`, `default: null`, and
 * `anyOf: [X, {type: null}]` (optional already shows as "not in required"). Sent every round.
 */
export function leanSchema(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(leanSchema)
  if (!isRecord(node)) return node
  let out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(node)) {
    if (key === 'title' && typeof value === 'string') continue
    if (key === 'default' && value === null) continue
    if ((key === 'properties' || key === '$defs' || key === 'definitions') && isRecord(value)) {
      out[key] = Object.fromEntries(Object.entries(value).map(([name, child]) => [name, leanSchema(child)]))
      continue
    }
    out[key] = leanSchema(value)
  }
  if (Array.isArray(out.anyOf)) {
    const alternatives = out.anyOf.filter((item) => !(isRecord(item) && item.type === 'null'))
    if (alternatives.length === 1 && isRecord(alternatives[0])) {
      const { anyOf: _anyOf, ...rest } = out
      out = { ...alternatives[0], ...rest }
    } else if (alternatives.length !== out.anyOf.length) {
      out.anyOf = alternatives
    }
  }
  return out
}

function normalizeToolParameters(schema?: Record<string, unknown>): Record<string, unknown> {
  if (!schema || typeof schema !== 'object') {
    return { type: 'object', properties: {} }
  }
  if (schema.type === 'object') {
    return leanSchema(schema) as Record<string, unknown>
  }
  return {
    type: 'object',
    properties: (leanSchema(schema.properties) as Record<string, unknown> | undefined) ?? {},
    required: schema.required,
  }
}

function mcpToolToDefinition(
  serverId: string,
  serverName: string,
  tool: { name: string; description?: string; inputSchema?: Record<string, unknown> },
): ToolDefinition {
  return {
    type: 'function',
    function: {
      name: encodeMcpToolName(serverId, tool.name),
      description: `[${serverName}] ${tool.description ?? tool.name}`,
      parameters: normalizeToolParameters(tool.inputSchema),
    },
  }
}

function isRemoteMcpType(type: string | undefined): boolean {
  return type === 'stdio' || type === 'sse' || type === 'streamableHttp'
}

function appendUniqueTools(
  tools: ToolDefinition[],
  seen: Set<string>,
  defs: ToolDefinition[],
): void {
  for (const tool of defs) {
    if (seen.has(tool.function.name)) continue
    seen.add(tool.function.name)
    tools.push(tool)
  }
}

export async function resolveToolDefinitions(
  mcpServerIds: string[],
  options?: ResolveToolOptions,
): Promise<ToolDefinition[]> {
  const tools: ToolDefinition[] = [...PREAUTH_TOOL_DEFS]
  const seen = new Set(tools.map((tool) => tool.function.name))

  await ensureMcpServersConnected(mcpServerIds)

  for (const serverId of mcpServerIds) {
    const config = getMcpServer(serverId)
    if (!config?.enabled) continue

    if (config.type === 'builtin') {
      const builtinId = config.builtinId ?? serverId
      appendUniqueTools(tools, seen, BUILTIN_MCP_TOOL_DEFS[builtinId] ?? [])
      continue
    }

    if (!isRemoteMcpType(config.type)) continue

    const active = getMcpClientState(serverId)
    if (!active?.connected) continue

    const result = await active.client.listTools()
    for (const tool of result.tools) {
      const encodedName = encodeMcpToolName(serverId, tool.name)
      if (seen.has(encodedName)) continue
      seen.add(encodedName)
      tools.push(mcpToolToDefinition(serverId, config.name, tool))
    }
  }

  if (options?.memoryEnabled) {
    appendUniqueTools(tools, seen, MEMORY_TOOL_DEFS)
  }

  if (options?.localKnowledgeEnabled) {
    appendUniqueTools(tools, seen, LOCAL_KNOWLEDGE_TOOL_DEFS)
  }

  if (options?.notesEnabled !== false) {
    appendUniqueTools(tools, seen, NOTES_TOOL_DEFS)
  }

  if (options?.autonomousMode) {
    appendUniqueTools(tools, seen, AUTONOMOUS_TASK_TOOL_DEFS)
  }

  return tools
}
