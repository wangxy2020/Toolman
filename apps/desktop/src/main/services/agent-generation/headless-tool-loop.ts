import { ProviderError, type ChatMessage, type ToolCall, type ToolDefinition } from '@toolman/model-gateway'

import type { getProviderConfig } from '../provider.service'
import {
  compactChatMessagesForLongToolLoop,
  replaceChatMessages,
  sanitizeChatMessagesForToolPairing,
} from './chat-context-fit'
import { getModelGateway } from './stream-completion'
import { estimateTokenCount, IMAGE_DATA_URL_TOKEN_COST } from './token-usage'

export interface HeadlessToolOutcome {
  /** Full text handed back to the model as the tool result. */
  result: string
  /** Images the model should see right after this tool batch (data URLs). */
  images?: Array<{ label: string; dataUrl: string }>
}

interface HeadlessToolLoopOptions {
  providerConfig: NonNullable<ReturnType<typeof getProviderConfig>>
  model: string
  /** Mutated in place: assistant tool calls and tool results are appended. */
  messages: ChatMessage[]
  tools: ToolDefinition[]
  temperature?: number
  maxTokens?: number
  maxRounds: number
  signal?: AbortSignal
  executeTool: (call: ToolCall, round: number) => Promise<HeadlessToolOutcome>
  /** Return false to stop before the next model round (cancel / pause). */
  shouldContinue?: () => boolean
  onText?: (text: string) => void
  onThinking?: (text: string) => void
  onUsage?: (usage: { prompt: number; completion: number; total: number }) => void
  onModelTurn?: (turn: { round: number; text: string; toolCalls: ToolCall[] }) => void
  compactAfterRounds?: number
  extraBody?: Record<string, unknown>
  /** No stream chunk for this long → the round is retried, then fails. Local models prefill slowly. */
  idleTimeoutMs?: number
}

/** Retries per model round for 429 / 5xx / stalled streams before the error reaches the task. */
const RETRYABLE_ROUND_ATTEMPTS = 3
const RETRY_DELAYS_MS = [3_000, 10_000]

function waitForRetry(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms)
    function done() {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    signal?.addEventListener('abort', done, { once: true })
  })
}

interface HeadlessToolLoopResult {
  rounds: number
  hitRoundLimit: boolean
  /** Text of the final model turn that made no tool call. */
  finalText: string
  stopped: boolean
}

/**
 * Provider-agnostic observe → call tool → observe loop with no UI coupling.
 * Used by the task runtime; the chat path keeps its own streaming variant.
 */
export async function runHeadlessToolLoop(options: HeadlessToolLoopOptions): Promise<HeadlessToolLoopResult> {
  const gateway = getModelGateway()
  let round = 0
  let finalText = ''
  while (round < options.maxRounds) {
    if (options.signal?.aborted) throw new ProviderError('任务已取消')
    if (options.shouldContinue && !options.shouldContinue()) {
      return { rounds: round, hitRoundLimit: false, finalText, stopped: true }
    }

    let streamedContent = ''
    let toolCalls: ToolCall[] = []
    let reportedUsage: { prompt: number; completion: number; total: number } | undefined
    const requestMessages = sanitizeChatMessagesForToolPairing(options.messages)
    if (requestMessages.length === 0) {
      throw new ProviderError('模型请求消息为空，已停止本轮')
    }
    const idleTimeoutMs = options.idleTimeoutMs ?? 180_000
    for (let attempt = 1; ; attempt += 1) {
      streamedContent = ''
      toolCalls = []
      reportedUsage = undefined
      const roundAbort = new AbortController()
      const abortRound = () => roundAbort.abort()
      options.signal?.addEventListener('abort', abortRound)
      let idleTimer: ReturnType<typeof setTimeout> | undefined
      const bumpIdle = () => {
        if (idleTimer) clearTimeout(idleTimer)
        idleTimer = setTimeout(abortRound, idleTimeoutMs)
      }
      bumpIdle()
      try {
        for await (const chunk of gateway.chatStream(options.providerConfig, {
          model: options.model,
          messages: requestMessages,
          tools: options.tools,
          temperature: options.temperature,
          maxTokens: options.maxTokens,
          signal: roundAbort.signal,
          ...(options.extraBody ? { extraBody: options.extraBody } : {}),
        })) {
          bumpIdle()
          if (chunk.type === 'reasoning-delta' && chunk.text) options.onThinking?.(chunk.text)
          if (chunk.type === 'text-delta' && chunk.text) {
            streamedContent += chunk.text
            options.onText?.(chunk.text)
          }
          if (chunk.type === 'error') {
            throw new ProviderError(chunk.error ?? '模型流式输出失败', true)
          }
          if (chunk.type === 'done') {
            if (chunk.usage && (chunk.usage.total ?? 0) > 0) {
              reportedUsage = chunk.usage
              options.onUsage?.(chunk.usage)
            }
            toolCalls = (chunk.toolCalls ?? []).map((call, index) => ({
              ...call,
              id: call.id?.trim() || `call_${round}_${index}_${call.name}`,
            }))
          }
        }
        break
      } catch (error) {
        if (options.signal?.aborted) throw new ProviderError('任务已取消')
        const failure =
          roundAbort.signal.aborted
            ? new ProviderError('模型长时间没有返回，已停止本轮', true)
            : error
        const retryable = failure instanceof ProviderError && failure.retryable
        if (!retryable || attempt >= RETRYABLE_ROUND_ATTEMPTS) throw failure
        await waitForRetry(RETRY_DELAYS_MS[attempt - 1] ?? 10_000, options.signal)
        if (options.signal?.aborted) throw new ProviderError('任务已取消')
      } finally {
        if (idleTimer) clearTimeout(idleTimer)
        options.signal?.removeEventListener('abort', abortRound)
      }
    }

    // Local providers often omit usage on tool rounds — estimate so the UI is not blank/zero.
    if (!reportedUsage && options.onUsage) {
      let images = 0
      const promptChars = requestMessages
        .map((message) => {
          const content = message.content
          if (typeof content === 'string') return content
          if (!Array.isArray(content)) return JSON.stringify(message)
          return content
            .map((part) => {
              if (typeof part === 'string') return part
              if (part && typeof part === 'object' && 'text' in part) return String((part as { text?: unknown }).text ?? '')
              if (part && typeof part === 'object') images += 1
              return ''
            })
            .join('\n')
        })
        .join('\n')
      const toolArgs = toolCalls.map((call) => `${call.name}:${call.arguments ?? ''}`).join('\n')
      // Tool schemas are re-sent every round and often outweigh the messages.
      const toolTokens = options.tools.length ? estimateTokenCount(JSON.stringify(options.tools)) : 0
      const prompt = estimateTokenCount(promptChars) + toolTokens + images * IMAGE_DATA_URL_TOKEN_COST
      const completion = estimateTokenCount(`${streamedContent}\n${toolArgs}`)
      options.onUsage({ prompt, completion, total: prompt + completion })
    }

    options.onModelTurn?.({ round, text: streamedContent, toolCalls })

    if (toolCalls.length === 0) {
      finalText = streamedContent
      return { rounds: round, hitRoundLimit: false, finalText, stopped: false }
    }

    options.messages.push({ role: 'assistant', content: streamedContent || '', tool_calls: toolCalls })

    // Images must follow the whole tool batch — providers reject role:tool gaps.
    const pendingImages: ChatMessage[] = []
    for (const call of toolCalls) {
      const outcome = await options.executeTool(call, round)
      options.messages.push({ role: 'tool', tool_call_id: call.id, content: outcome.result })
      for (const image of outcome.images ?? []) {
        pendingImages.push({
          role: 'user',
          content: [
            { type: 'text', text: image.label },
            { type: 'image_url', image_url: { url: image.dataUrl } },
          ],
        })
      }
    }
    if (pendingImages.length > 0) options.messages.push(...pendingImages)

    replaceChatMessages(options.messages, sanitizeChatMessagesForToolPairing(options.messages))

    round += 1
    const compactAfter = options.compactAfterRounds ?? 8
    if (round >= compactAfter) {
      replaceChatMessages(options.messages, compactChatMessagesForLongToolLoop(options.messages, round, compactAfter))
    }
  }

  return { rounds: round, hitRoundLimit: true, finalText, stopped: false }
}
