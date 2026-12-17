import { isAbsolute, resolve } from 'node:path'

import { parseToolArgsJsonLenient } from '@toolman/shared'

import { decodeMcpToolName } from '../mcp-tool-utils'

const MCP_PATH_KEYS = [
  'path',
  'filePath',
  'file_path',
  'source_path',
  'source_file',
  'source_interpretation_path',
  'constraints_path',
  'manifest_path',
  'design_model_path',
  'interpretation_path',
  'outputPath',
  'output_path',
  'cwd',
  'directory',
  'dir',
  'project_path',
] as const

export function resolveTaskToolAbsolutePath(pathArg: string, workingDirectory: string): string {
  const trimmed = pathArg.trim()
  if (!trimmed) return trimmed
  if (isAbsolute(trimmed)) return trimmed
  return resolve(workingDirectory, trimmed)
}

export function absolutizeTaskMcpToolArgs(
  toolName: string,
  argsJson: string,
  workingDirectory: string,
): string {
  const mcpTarget = decodeMcpToolName(toolName)
  if (!mcpTarget) return argsJson

  const args = parseToolArgsJsonLenient(argsJson)
  const next = { ...args }
  for (const key of MCP_PATH_KEYS) {
    const raw = next[key]
    if (typeof raw !== 'string' || !raw.trim()) continue
    next[key] = resolveTaskToolAbsolutePath(raw, workingDirectory)
  }

  return JSON.stringify(next)
}
