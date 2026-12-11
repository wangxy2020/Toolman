import type { ChatMessage, ToolCall } from './types.js'

function normalizeToolCalls(calls: ToolCall[]): ToolCall[] {
  return calls.map((call, index) => ({
    ...call,
    id: call.id?.trim() || `toolcall_${index}_${call.name || 'fn'}`,
  }))
}

/**
 * OpenAI-compatible APIs (incl. DeepSeek) require every `role:tool` message to
 * follow an assistant message that declared matching `tool_calls`, with no
 * other roles between that assistant and its tool results.
 */
export function sanitizeChatMessagesForToolPairing(messages: ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = []
  let index = 0

  while (index < messages.length) {
    const message = messages[index]!

    if (message.role === 'tool') {
      index += 1
      continue
    }

    if (message.role === 'assistant' && message.tool_calls?.length) {
      const normalizedCalls = normalizeToolCalls(message.tool_calls)
      index += 1

      const neededIds = new Set(normalizedCalls.map((call) => call.id))
      const answered = new Map<string, ChatMessage>()
      const deferredUsers: ChatMessage[] = []

      while (index < messages.length && answered.size < neededIds.size) {
        const next = messages[index]!
        if (next.role === 'tool') {
          const callId = next.tool_call_id?.trim() ?? ''
          if (callId && neededIds.has(callId) && !answered.has(callId)) {
            answered.set(callId, { ...next, tool_call_id: callId })
          }
          index += 1
          continue
        }
        if (next.role === 'user') {
          deferredUsers.push(next)
          index += 1
          continue
        }
        break
      }

      const answeredCalls = normalizedCalls.filter((call) => answered.has(call.id))
      if (answeredCalls.length === 0) {
        out.push({ role: 'assistant', content: message.content })
      } else {
        out.push({
          role: 'assistant',
          content: message.content,
          tool_calls: answeredCalls,
        })
        for (const call of answeredCalls) {
          const toolMessage = answered.get(call.id)
          if (toolMessage) out.push(toolMessage)
        }
      }
      out.push(...deferredUsers)
      continue
    }

    out.push(message)
    index += 1
  }

  return out
}
