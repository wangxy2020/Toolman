import type { ContentBlock, TaskEvent } from '@toolman/shared'

import { getMessageRepository } from '../../db/repos'
import { emitStreamEvent } from '../agent-generation/emit'
import { localizeTaskFailureReason } from './chat-task-send-helpers'
import { getAgentTask } from './store'
import { formatTaskEventThinkingLine } from './task-progress-presenter'

export { formatTaskEventThinkingLine }

const PUBLISH_THROTTLE_MS = 200
/**
 * Bubble must show 思考过程 + tools. Cap only extreme logs; checklist stays in TaskStatusMenu.
 */
const MAX_THINKING_LINES = 80

type ToolCardState = {
  toolCallId: string
  name: string
  arguments?: string
  result: string
  status: 'running' | 'done' | 'failed'
}

/**
 * Hidden/duplicate status text when thinking already shows the log.
 * Kept short so it never replaces 思考过程 / 正在执行工具 in the bubble.
 */
export function formatTaskProgressVisibleText(lines: string[]): string {
  const recent = lines.slice(-6)
  const omitted = Math.max(0, lines.length - recent.length)
  const header = '⏳ 长任务执行中…'
  const body = omitted > 0 ? [`…（更早 ${omitted} 步已省略）`, ...recent] : recent
  return [header, '', ...body].join('\n')
}

/** Full stage log for 思考过程 (must remain visible in the bubble). */
export function formatTaskProgressThinkingText(lines: string[]): string {
  const recent = lines.slice(-MAX_THINKING_LINES)
  const omitted = Math.max(0, lines.length - recent.length)
  if (omitted <= 0) return recent.join('\n')
  return [`…（更早 ${omitted} 条已省略）`, ...recent].join('\n')
}

function toolCallIdForEvent(
  event: Extract<TaskEvent, { type: 'task.tool.started' | 'task.tool.finished' }>,
): string {
  return event.toolCallId || event.stepId || `tool-${event.toolName}`
}

/**
 * Stream long-task chat as: 正在执行工具 + 思考过程 (+ short status text).
 * Task checklist belongs in the header TaskStatusMenu — not instead of these blocks.
 */
export function createTaskChatProgressPublisher(options: {
  sessionId: string
  assistantMessageId: string
  modelId: string
  taskId?: string
  /** Task's cumulative token total before this turn started, so the bubble shows only this turn's delta. */
  baselineTokens?: number
  /** Prefer macro/slot path label over generic「正在规划」. */
  initialThinkingLine?: string
}) {
  const lines: string[] = [
    options.initialThinkingLine?.trim() || '· 长任务已启动，正在规划…',
  ]
  const tools = new Map<string, ToolCardState>()
  const dirtyToolIds = new Set<string>()
  let publishTimer: ReturnType<typeof setTimeout> | null = null
  let pendingPublish = false
  let emitAllToolsOnce = true
  const thinkingStartedAtMs = Date.now()

  const thinkingDurationSeconds = () =>
    Math.max(0, Math.round((Date.now() - thinkingStartedAtMs) / 1000))

  const buildThinkingBlock = (): ContentBlock => ({
    type: 'thinking',
    text: formatTaskProgressThinkingText(lines),
    startedAtMs: thinkingStartedAtMs,
    durationSeconds: thinkingDurationSeconds(),
  })

  const buildContentBlocks = (): ContentBlock[] => {
    const toolBlocks: ContentBlock[] = [...tools.values()].map((tool) => ({
      type: 'tool' as const,
      toolCallId: tool.toolCallId,
      name: tool.name,
      arguments: tool.arguments,
      result: tool.result,
      status: tool.status,
    }))
    return [
      ...toolBlocks,
      buildThinkingBlock(),
      { type: 'text', text: formatTaskProgressVisibleText(lines) },
    ]
  }

  const cumulativeTokenUsage = () => {
    if (!options.taskId) return null
    const total = getAgentTask(options.taskId)?.budget.used.total ?? 0
    const delta = total - (options.baselineTokens ?? 0)
    if (!Number.isFinite(delta) || delta <= 0) return null
    // Agent-loop only accumulates a running total; prompt/completion split is unavailable.
    return { prompt: 0, completion: 0, total: Math.round(delta) }
  }

  const publishNow = () => {
    pendingPublish = false
    const thinkingText = formatTaskProgressThinkingText(lines)
    const visibleText = formatTaskProgressVisibleText(lines)
    const contentBlocks = buildContentBlocks()
    const tokenUsage = cumulativeTokenUsage()
    const toolIdsToEmit = emitAllToolsOnce
      ? [...tools.keys()]
      : [...dirtyToolIds]
    emitAllToolsOnce = false
    dirtyToolIds.clear()

    getMessageRepository().update(options.assistantMessageId, {
      status: 'streaming',
      content: visibleText,
      contentBlocks,
      ...(tokenUsage ? { tokenUsage } : {}),
    })

    const timestamp = Date.now()
    emitStreamEvent({
      type: 'message.delta',
      sessionId: options.sessionId,
      messageId: options.assistantMessageId,
      modelId: options.modelId,
      delta: {
        type: 'thinking',
        text: thinkingText,
        replace: true,
        startedAtMs: thinkingStartedAtMs,
        durationSeconds: thinkingDurationSeconds(),
      },
      timestamp,
    })
    emitStreamEvent({
      type: 'message.delta',
      sessionId: options.sessionId,
      messageId: options.assistantMessageId,
      modelId: options.modelId,
      delta: { type: 'text', text: visibleText, replace: true },
      timestamp,
    })

    for (const toolCallId of toolIdsToEmit) {
      const tool = tools.get(toolCallId)
      if (!tool) continue
      emitStreamEvent({
        type: 'message.delta',
        sessionId: options.sessionId,
        messageId: options.assistantMessageId,
        modelId: options.modelId,
        delta: {
          type: 'tool',
          toolCallId: tool.toolCallId,
          name: tool.name,
          arguments: tool.arguments,
          result: tool.result,
          status: tool.status,
        },
        timestamp,
      })
    }
  }

  const schedulePublish = () => {
    pendingPublish = true
    if (publishTimer) return
    publishTimer = setTimeout(() => {
      publishTimer = null
      if (pendingPublish) publishNow()
    }, PUBLISH_THROTTLE_MS)
  }

  publishNow()

  return {
    appendEvent(event: TaskEvent) {
      if (event.type === 'task.tool.started') {
        const toolCallId = toolCallIdForEvent(event)
        tools.set(toolCallId, {
          toolCallId,
          name: event.toolName,
          result: '',
          status: 'running',
        })
        dirtyToolIds.add(toolCallId)
      } else if (event.type === 'task.tool.finished') {
        const toolCallId = toolCallIdForEvent(event)
        const existing = tools.get(toolCallId)
        tools.set(toolCallId, {
          toolCallId,
          name: event.toolName,
          arguments: existing?.arguments,
          // No placeholder "ok" — empty result means success with no payload.
          result: event.success
            ? ''
            : localizeTaskFailureReason(event.error || 'failed'),
          status: event.success ? 'done' : 'failed',
        })
        dirtyToolIds.add(toolCallId)
      }

      const line = formatTaskEventThinkingLine(event)
      if (line) lines.push(line)
      schedulePublish()
    },
    flush() {
      if (publishTimer) {
        clearTimeout(publishTimer)
        publishTimer = null
      }
      emitAllToolsOnce = true
      if (pendingPublish || lines.length > 0) publishNow()
    },
    getThinkingText() {
      return formatTaskProgressThinkingText(lines)
    },
    getThinkingMeta() {
      return {
        startedAtMs: thinkingStartedAtMs,
        durationSeconds: thinkingDurationSeconds(),
      }
    },
    getToolBlocks(): ContentBlock[] {
      return [...tools.values()].map((tool) => ({
        type: 'tool' as const,
        toolCallId: tool.toolCallId,
        name: tool.name,
        arguments: tool.arguments,
        result: tool.result,
        status: tool.status,
      }))
    },
    getTokenUsage() {
      return cumulativeTokenUsage()
    },
  }
}
