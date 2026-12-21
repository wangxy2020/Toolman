import type { ChatMessage } from '@toolman/model-gateway'
import { sanitizeChatMessagesForToolPairing } from '@toolman/model-gateway'

import { stripComputerUseImageMarker } from '../computer-use/computer-use.service'

export { sanitizeChatMessagesForToolPairing }

/** Replace `target` in place. A no-op compact may return the same array. */
export function replaceChatMessages(target: ChatMessage[], next: ChatMessage[]): void {
  if (next === target) return
  target.length = 0
  target.push(...next)
}

/** At or above what the task loop already sizes results to, so those are never cut again. */
const MAX_TOOL_RESULT_CHARS = 12_000
const MAX_KEPT_TOOL_ROUNDS = 20
/**
 * Past the limit, drop down to this many in one go. The kept prefix then stays byte-identical for
 * several rounds, so the provider's prompt cache keeps working instead of missing every round.
 */
const KEPT_TOOL_ROUNDS_AFTER_TRIM = 12
const FULL_RESULT_MARK = '\n…（完整结果'

/** Keep system prompts and the latest user turn (images stay). Drop older conversation. */
export function compactChatMessagesForContextRetry(messages: ChatMessage[]): ChatMessage[] | null {
  const system = messages.filter((message) => message.role === 'system')
  let lastUserIndex = -1
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === 'user') {
      lastUserIndex = index
      break
    }
  }
  if (lastUserIndex < 0) return null
  const compacted = [...system, messages[lastUserIndex]!]
  if (compacted.length >= messages.length) return null
  return compacted
}

function summarizeToolContent(content: ChatMessage['content']): string {
  const text =
    typeof content === 'string'
      ? content
      : content
          .map((part) => (part.type === 'text' ? part.text ?? '' : '[image]'))
          .join('\n')
  const stripped = stripComputerUseImageMarker(text)
  if (stripped.length <= MAX_TOOL_RESULT_CHARS) return stripped
  // The trailing pointer to the full result is what lets the model read the rest.
  const markAt = stripped.lastIndexOf(FULL_RESULT_MARK)
  const mark = markAt >= 0 && stripped.length - markAt < 400 ? stripped.slice(markAt) : ''
  const body = mark ? stripped.slice(0, markAt) : stripped
  return `${body.slice(0, MAX_TOOL_RESULT_CHARS)}\n…(已压缩工具输出)${mark}`
}

/** Walk back from a tool index to the assistant that owns that tool batch. */
function startOfToolBatch(messages: ChatMessage[], toolIndex: number): number {
  for (let index = toolIndex; index >= 0; index -= 1) {
    const message = messages[index]!
    if (message.role === 'assistant' && message.tool_calls?.length) return index
  }
  return toolIndex
}

/** A dropped user turn keeps its words; screenshots in it become a placeholder. */
function textOnlyUserMessage(message: ChatMessage): ChatMessage {
  if (typeof message.content === 'string') return message
  const text = message.content
    .map((part) => (part.type === 'text' ? part.text ?? '' : '[图片已省略]'))
    .join('\n')
  return { role: 'user', content: text }
}

/**
 * Proactively shrink long tool loops: truncate old tool outputs and drop stale
 * computer-screenshot image turns while keeping recent observe→act context.
 * User messages are never dropped — they carry what the task is for.
 */
export function compactChatMessagesForLongToolLoop(
  messages: ChatMessage[],
  round: number,
  minRound = 8,
): ChatMessage[] {
  if (round < minRound) return messages.slice()

  const system = messages.filter((message) => message.role === 'system')
  const rest = messages.filter((message) => message.role !== 'system')

  const toolIndexes = rest
    .map((message, index) => (message.role === 'tool' ? index : -1))
    .filter((index) => index >= 0)
  const keepFrom =
    toolIndexes.length > MAX_KEPT_TOOL_ROUNDS
      ? startOfToolBatch(rest, toolIndexes[toolIndexes.length - KEPT_TOOL_ROUNDS_AFTER_TRIM]!)
      : 0

  const keptUsers = rest
    .slice(0, keepFrom)
    .filter((message) => message.role === 'user')
    .map(textOnlyUserMessage)
  const sliced = [...keptUsers, ...rest.slice(keepFrom)]
  let lastImage = -1
  for (let index = sliced.length - 1; index >= 0; index -= 1) {
    const message = sliced[index]
    if (
      message?.role === 'user' &&
      Array.isArray(message.content) &&
      message.content.some((part) => part.type === 'image_url')
    ) {
      lastImage = index
      break
    }
  }
  const trimmed = sliced.map((message, index, arr) => {
    if (message.role === 'tool') {
      return { ...message, content: summarizeToolContent(message.content) }
    }
    if (
      message.role === 'user' &&
      Array.isArray(message.content) &&
      message.content.some((part) => part.type === 'image_url') &&
      index !== lastImage &&
      index < arr.length - 6
    ) {
      return { role: 'user' as const, content: '[先前桌面截图已省略以节省上下文]' }
    }
    return message
  })

  return sanitizeChatMessagesForToolPairing([...system, ...trimmed])
}
