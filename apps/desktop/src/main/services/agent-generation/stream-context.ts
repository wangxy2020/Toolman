import { getMessageRepository } from '../../db/repos'
import { MessageStreamBuffers } from '../message-stream-buffers'
import { emitStreamEvent } from './emit'
import type { GenerationStreamContext, ToolUpdatePayload } from './types'

export function createGenerationStreamContext(options: {
  sessionId: string
  assistantMessageId: string
  modelId: string
}): GenerationStreamContext {
  const messages = getMessageRepository()
  const buffers = new MessageStreamBuffers()
  let persistTimer: ReturnType<typeof setTimeout> | null = null
  let thinkingEmitTimer: ReturnType<typeof setTimeout> | null = null
  let pendingThinkingEmit = false
  const THINKING_EMIT_THROTTLE_MS = 120

  const persistBlocks = (immediate = false) => {
    const flush = () => {
      persistTimer = null
      messages.updateStreamBlocks(options.assistantMessageId, buffers.toContentBlocks())
    }

    if (immediate) {
      if (persistTimer) {
        clearTimeout(persistTimer)
        persistTimer = null
      }
      flush()
      return
    }

    if (persistTimer) return
    persistTimer = setTimeout(flush, 300)
  }

  const emitThinkingDelta = (
    text: string,
    durationSeconds?: number | null,
    replace = false,
  ) => {
    const startedAtMs = buffers.getThinkingStartedAtMs()
    emitStreamEvent({
      type: 'message.delta',
      sessionId: options.sessionId,
      messageId: options.assistantMessageId,
      modelId: options.modelId,
      delta: {
        type: 'thinking',
        text,
        ...(replace ? { replace: true } : {}),
        ...(startedAtMs != null ? { startedAtMs } : {}),
        ...(durationSeconds != null ? { durationSeconds } : {}),
      },
      timestamp: Date.now(),
    })
  }

  const flushThinkingEmit = () => {
    thinkingEmitTimer = null
    if (!pendingThinkingEmit) return
    pendingThinkingEmit = false
    const thinking = buffers.toContentBlocks().find((block) => block.type === 'thinking')
    if (thinking?.type === 'thinking') {
      emitThinkingDelta(thinking.text, null, true)
    }
  }

  const scheduleThinkingEmit = (immediate = false) => {
    if (immediate) {
      if (thinkingEmitTimer) {
        clearTimeout(thinkingEmitTimer)
        thinkingEmitTimer = null
      }
      pendingThinkingEmit = true
      flushThinkingEmit()
      return
    }
    pendingThinkingEmit = true
    if (thinkingEmitTimer) return
    thinkingEmitTimer = setTimeout(flushThinkingEmit, THINKING_EMIT_THROTTLE_MS)
  }

  const appendStatus = (text: string) => {
    buffers.appendStatus(text)
    persistBlocks(true)
    scheduleThinkingEmit(true)
  }

  const appendThinking = (text: string) => {
    buffers.appendThinking(text)
    persistBlocks()
    // Throttle full-replace thinking deltas — unthrottled tool-loop streams white-screened the UI.
    scheduleThinkingEmit()
  }

  const emitThinkingDurationIfNeeded = () => {
    if (thinkingEmitTimer) {
      clearTimeout(thinkingEmitTimer)
      thinkingEmitTimer = null
    }
    if (pendingThinkingEmit) flushThinkingEmit()
    buffers.finalizeThinkingDuration()
    const thinkingDurationSeconds = buffers.getThinkingDurationSeconds()
    if (thinkingDurationSeconds === null) return
    emitThinkingDelta('', thinkingDurationSeconds)
  }

  const appendText = (text: string) => {
    if (pendingThinkingEmit || thinkingEmitTimer) {
      scheduleThinkingEmit(true)
    }
    const durationBefore = buffers.getThinkingDurationSeconds()
    buffers.appendText(text)
    persistBlocks()

    // Publish thinking duration as soon as answer text starts / grows — not only
    // at message.done — so the UI shows wall-clock think time instead of paint time.
    const durationAfter = buffers.getThinkingDurationSeconds()
    if (
      durationAfter !== null &&
      (durationBefore === null || durationAfter > durationBefore)
    ) {
      emitThinkingDurationIfNeeded()
    }

    emitStreamEvent({
      type: 'message.delta',
      sessionId: options.sessionId,
      messageId: options.assistantMessageId,
      modelId: options.modelId,
      delta: { type: 'text', text },
      timestamp: Date.now(),
    })
  }

  const emitToolUpdate = (update: ToolUpdatePayload) => {
    const delta = buffers.upsertTool(update)
    persistBlocks()
    emitStreamEvent({
      type: 'message.delta',
      sessionId: options.sessionId,
      messageId: options.assistantMessageId,
      modelId: options.modelId,
      delta,
      timestamp: Date.now(),
    })
  }

  return {
    buffers,
    appendStatus,
    appendThinking,
    appendText,
    emitToolUpdate,
    emitThinkingDurationIfNeeded,
    persistBlocks,
  }
}
