import { toErrorMessage, type Message } from '@toolman/shared'
import { ProviderError, type ChatMessage, type ToolCall } from '@toolman/model-gateway'
import type { parseAssistantRuntime } from '../agent.service'
import { evaluateToolPermission } from '../permission.service'
import {
  requestToolApproval,
  grantToolApprovalScope,
  hasToolApprovalScope,
} from '../tool-approval.service'
import { executeToolCall } from '../tool-executor.service'
import type { getProviderConfig } from '../provider.service'
import type { GenerationStreamContext } from './types'
import {
  LIST_TOOL_RESULT_DISPLAY_LIMIT,
  LIST_TOOL_SHORT_NAMES,
  TOOL_RESULT_DISPLAY_LIMIT,
} from './types'
import { getModelGateway } from './stream-completion'
import { streamPlainCompletion } from './stream-completion'
import {
  compactChatMessagesForLongToolLoop,
  sanitizeChatMessagesForToolPairing,
} from './chat-context-fit'
import {
  extractComputerUseDataUrl,
  stripComputerUseImageMarker,
} from '../computer-use/computer-use.service'
import { isComputerUseToolName } from '../computer-use/computer-use-tools'
import { logStructured } from '../structured-log.service'

export async function runToolLoop(options: {
  sessionId: string
  assistantMessageId: string
  modelId: string
  providerConfig: NonNullable<ReturnType<typeof getProviderConfig>>
  model: string
  chatMessages: ChatMessage[]
  tools: Awaited<ReturnType<typeof import('../tool-registry').resolveToolDefinitions>>
  runtime: ReturnType<typeof parseAssistantRuntime>
  effectivePermissionMode: string
  sessionApprovalScopeKey: string
  computerUseEnabled?: boolean
  signal: AbortSignal
  stream: GenerationStreamContext
  onUsage: (usage: Message['tokenUsage']) => void
}): Promise<void> {
  const gateway = getModelGateway()
  const { stream, runtime } = options

  try {
    let round = 0
    let hitToolRoundLimit = false
    while (round < runtime.sessionRoundLimit) {
      let streamedContent = ''
      let toolCalls: ToolCall[] = []
      const requestMessages = sanitizeChatMessagesForToolPairing(options.chatMessages)
      for await (const chunk of gateway.chatStream(options.providerConfig, {
        model: options.model,
        messages: requestMessages,
        tools: options.tools,
        temperature: runtime.temperature,
        maxTokens: runtime.maxTokens,
        signal: options.signal,
      })) {
        if (chunk.type === 'reasoning-delta' && chunk.text) {
          stream.appendThinking(chunk.text)
        }
        if (chunk.type === 'text-delta' && chunk.text) {
          streamedContent += chunk.text
          stream.appendText(chunk.text)
        }
        if (chunk.type === 'done') {
          if (chunk.usage) {
            options.onUsage({
              prompt: chunk.usage.prompt,
              completion: chunk.usage.completion,
              total: chunk.usage.total,
            })
          }
          toolCalls = (chunk.toolCalls ?? []).map((call, callIndex) => ({
            ...call,
            id: call.id?.trim() || `call_${round}_${callIndex}_${call.name}`,
          }))
        }
      }

      if (toolCalls.length > 0) {
        options.chatMessages.push({
          role: 'assistant',
          content: streamedContent || '',
          tool_calls: toolCalls,
        })

        // Screenshots must not sit between tool results of the same assistant
        // batch — DeepSeek/OpenAI reject that as orphan `role:tool` messages.
        const pendingScreenshots: ChatMessage[] = []

        for (const call of toolCalls) {
          let sqlStatement: string | undefined
          try {
            const parsed = JSON.parse(call.arguments) as { sql?: string }
            sqlStatement = typeof parsed.sql === 'string' ? parsed.sql : undefined
          } catch {
            sqlStatement = undefined
          }

          stream.emitToolUpdate({
            toolCallId: call.id,
            name: call.name,
            arguments: call.arguments?.trim() || undefined,
            status: 'running',
          })

          const permission = evaluateToolPermission({
            toolName: call.name,
            permissionMode: runtime.permissionMode,
            toolStates: runtime.toolStates,
            sqlStatement,
            autonomousMode: runtime.autonomousMode,
          })

          let result: string
          if (!permission.allowed && permission.requiresApproval) {
            const skipApproval = hasToolApprovalScope(options.sessionApprovalScopeKey)

            if (skipApproval) {
              try {
                result = await executeToolCall(call.name, call.arguments, runtime.toolContext)
              } catch (error) {
                result = `Error: ${toErrorMessage(error, '工具执行失败')}`
              }
            } else {
              const approval = await requestToolApproval({
                toolName: call.name,
                arguments: call.arguments,
              })
              if (!approval.approved) {
                result = approval.timedOut
                  ? 'Error: 工具调用授权超时，请在弹出的「工具调用授权」窗口中点击允许'
                  : 'Error: 用户拒绝了工具调用'
              } else {
                grantToolApprovalScope(options.sessionApprovalScopeKey)
                try {
                  result = await executeToolCall(call.name, call.arguments, runtime.toolContext)
                } catch (error) {
                  result = `Error: ${toErrorMessage(error, '工具执行失败')}`
                }
              }
            }
          } else if (!permission.allowed) {
            result = `Error: ${permission.reason}`
          } else {
            try {
              result = await executeToolCall(call.name, call.arguments, runtime.toolContext)
            } catch (error) {
              result = `Error: ${toErrorMessage(error, '工具执行失败')}`
            }
          }

          if (isComputerUseToolName(call.name)) {
            logStructured(
              'computer-use',
              'info',
              `computer tool ${call.name} session=${options.sessionId} ok=${!result.startsWith('Error:')}`,
            )
            if (call.name !== 'computer_screenshot') {
              stream.appendStatus('正在操作桌面…\n')
            }
          }

          const dataUrl = extractComputerUseDataUrl(result)
          const toolContent = stripComputerUseImageMarker(result)

          options.chatMessages.push({
            role: 'tool',
            tool_call_id: call.id,
            content: toolContent,
          })

          if (dataUrl) {
            pendingScreenshots.push({
              role: 'user',
              content: [
                { type: 'text', text: '[computer_screenshot 桌面观察图像]' },
                { type: 'image_url', image_url: { url: dataUrl } },
              ],
            })
          }

          const shortToolName = call.name.startsWith('mcp__')
            ? (call.name.split('__').pop() ?? call.name)
            : call.name
          const displayLimit = LIST_TOOL_SHORT_NAMES.has(shortToolName)
            ? LIST_TOOL_RESULT_DISPLAY_LIMIT
            : TOOL_RESULT_DISPLAY_LIMIT
          const snippet =
            toolContent.length > displayLimit
              ? `${toolContent.slice(0, displayLimit)}…`
              : toolContent
          stream.emitToolUpdate({
            toolCallId: call.id,
            name: call.name,
            arguments: call.arguments?.trim() || undefined,
            result: snippet,
            status: result.startsWith('Error:') ? 'failed' : 'done',
          })
        }

        if (pendingScreenshots.length > 0) {
          options.chatMessages.push(...pendingScreenshots)
        }

        // Keep in-memory history provider-valid for the next round.
        const paired = sanitizeChatMessagesForToolPairing(options.chatMessages)
        options.chatMessages.length = 0
        options.chatMessages.push(...paired)

        round += 1
        if (round >= 8) {
          const compacted = compactChatMessagesForLongToolLoop(options.chatMessages, round)
          options.chatMessages.length = 0
          options.chatMessages.push(...compacted)
        }
        if (round >= runtime.sessionRoundLimit) {
          hitToolRoundLimit = true
        }
        continue
      }

      break
    }

    if (hitToolRoundLimit) {
      stream.appendText(
        `\n\n⚠️ 已达到工具调用轮次上限（${runtime.sessionRoundLimit} 轮），已停止继续调用工具。可在智能体设置中调高「会话轮次上限」。`,
      )
    }
  } catch (toolError) {
    if (toolError instanceof ProviderError) {
      await streamPlainCompletion({
        sessionId: options.sessionId,
        assistantMessageId: options.assistantMessageId,
        modelId: options.modelId,
        providerConfig: options.providerConfig,
        model: options.model,
        chatMessages: sanitizeChatMessagesForToolPairing(options.chatMessages),
        temperature: runtime.temperature,
        maxTokens: runtime.maxTokens,
        signal: options.signal,
        onText: stream.appendText,
        onThinking: stream.appendThinking,
        onUsage: options.onUsage,
      })
    } else {
      throw toolError
    }
  }
}
