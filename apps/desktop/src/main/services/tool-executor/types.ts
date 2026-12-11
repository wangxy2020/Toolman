import { parseToolArgsJsonLenient } from '@toolman/shared'

import { FilesystemSandbox } from '../filesystem-sandbox.service'

export interface ToolExecutionContext {
  workingDirectory?: string
  environmentVariables?: string
  workspaceId?: string
  assistantId?: string
  memoryEnabled?: boolean
  mcpServerIds?: string[]
}

export function sandboxFor(context: ToolExecutionContext): FilesystemSandbox {
  return FilesystemSandbox.fromContext(context.workingDirectory)
}

export function parseArgs(raw: string): Record<string, unknown> {
  return parseToolArgsJsonLenient(raw)
}
