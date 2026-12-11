import { randomUUID } from 'node:crypto'

import { tryMatchSketchUpBranchEditMacro } from '../task-runtime/branch-edit-macros'
import { executeToolCall } from '../tool-executor/handlers'
import type { GenerationStreamContext } from './types'

function hasSketchUpMcp(mcpServerIds: string[]): boolean {
  return mcpServerIds.some((id) => /sketchup/i.test(String(id)))
}

function summarizeToolOutput(text: string, max = 400): string {
  const trimmed = text.trim()
  if (!trimmed) return '(空输出)'
  if (/^Error:/i.test(trimmed)) return trimmed.slice(0, max)
  return trimmed.length > max ? `${trimmed.slice(0, max)}…` : trimmed
}

/**
 * Ollama qwen3/gemma 路径会关掉 tools（preferGemmaOllamaStreamOnly），模型只能口述
 * create_box 而不会真正调用。L1 命中 SketchUp 宏时直接执行 MCP，不依赖模型 tool_calls。
 */
export async function tryRunSketchUpMacroInL1(options: {
  userText: string
  mcpServerIds: string[]
  workspaceId?: string
  assistantId?: string
  stream: GenerationStreamContext
  signal?: AbortSignal
}): Promise<{ ran: true; summary: string } | { ran: false }> {
  if (!hasSketchUpMcp(options.mcpServerIds)) return { ran: false }

  const macro = tryMatchSketchUpBranchEditMacro(options.userText)
  if (!macro?.steps.length) return { ran: false }

  options.stream.appendStatus(`${macro.summary}（本地模型跳过 tool 调用，直接执行）\n`)

  const outputs: string[] = []
  for (const step of macro.steps) {
    if (options.signal?.aborted) {
      throw new Error('已取消')
    }
    const toolName = step.tool?.toolName?.trim()
    if (!toolName) continue
    const argsJson = step.tool?.argsJson?.trim() || '{}'
    const toolCallId = randomUUID()
    const title = step.title || toolName

    options.stream.emitToolUpdate({
      toolCallId,
      name: toolName,
      status: 'running',
      arguments: argsJson,
    })

    try {
      const output = await executeToolCall(toolName, argsJson, {
        workspaceId: options.workspaceId,
        assistantId: options.assistantId,
        mcpServerIds: options.mcpServerIds,
      })
      const failed = /^Error:/i.test(output.trim())
      options.stream.emitToolUpdate({
        toolCallId,
        name: toolName,
        status: failed ? 'failed' : 'done',
        arguments: argsJson,
        result: output,
      })
      outputs.push(`- ${title}：${failed ? '失败' : '成功'}\n  ${summarizeToolOutput(output)}`)
      if (failed) {
        options.stream.appendText(
          `${macro.summary}\n\n执行中断：${title}\n${summarizeToolOutput(output)}\n`,
        )
        return { ran: true, summary: macro.summary }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      options.stream.emitToolUpdate({
        toolCallId,
        name: toolName,
        status: 'failed',
        arguments: argsJson,
        result: message,
      })
      options.stream.appendText(`${macro.summary}\n\n执行失败：${title}\n${message}\n`)
      return { ran: true, summary: macro.summary }
    }
  }

  options.stream.appendText(
    [
      macro.summary,
      '',
      '已直接调用 SketchUp MCP（不依赖当前模型的 tool calling）：',
      ...outputs,
      '',
      '请在 SketchUp 中查看场景确认。',
    ].join('\n'),
  )
  return { ran: true, summary: macro.summary }
}
