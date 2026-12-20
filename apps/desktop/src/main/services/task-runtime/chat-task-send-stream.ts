import type { ContentBlock } from '@toolman/shared'

import { getMessageRepository } from '../../db/repos'
import { emitStreamEvent } from '../agent-generation/emit'
import { broadcastSessionMessagesReload } from '../stream-broadcast'
import { logStructured } from '../structured-log.service'
import { toErrorMessage } from '@toolman/shared'
import { awaitTaskRun } from './task-queue/task-resume.service'
import { TaskWorkerAbortedError } from './task-queue/task-worker.service'
import { getAgentTask } from './store'
import { subscribeTaskEvents } from './task-event.service'
import { createTaskChatProgressPublisher } from './task-chat-progress'
import {
  buildTaskAssistantContentBlocks,
  readTaskFailureReason,
} from './chat-task-send-helpers'
import { prepareTaskForChatSend } from './chat-task-send-prepare'
import { prepareTaskToolRuntime } from './task-runtime-tool-context'

function taskTokenUsage(
  taskId?: string,
  baselineTokens = 0,
): { prompt: number; completion: number; total: number } | null {
  if (!taskId) return null
  const total = getAgentTask(taskId)?.budget.used.total ?? 0
  const delta = total - baselineTokens
  if (!Number.isFinite(delta) || delta <= 0) return null
  return { prompt: 0, completion: 0, total: Math.round(delta) }
}

function finalizeAssistantMessage(options: {
  sessionId: string
  assistantMessageId: string
  contentBlocks: ContentBlock[]
  status: 'completed' | 'failed'
  error?: { code: 'INTERNAL_ERROR'; message: string; retryable: boolean }
  timestamp?: number
  tokenUsage?: { prompt: number; completion: number; total: number } | null
}): void {
  const text = options.contentBlocks
    .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
    .map((block) => block.text)
    .join('\n\n')

  const timestamp = options.timestamp ?? Date.now()
  const tokenUsage = options.tokenUsage ?? null

  getMessageRepository().update(options.assistantMessageId, {
    status: options.status,
    content: text,
    contentBlocks: options.contentBlocks,
    error: options.status === 'failed' ? (options.error ?? null) : null,
    ...(tokenUsage ? { tokenUsage } : {}),
  })

  if (options.status === 'failed' && options.error) {
    emitStreamEvent({
      type: 'message.error',
      sessionId: options.sessionId,
      messageId: options.assistantMessageId,
      error: options.error,
      timestamp,
    })
  }

  emitStreamEvent({
    type: 'message.done',
    sessionId: options.sessionId,
    messageId: options.assistantMessageId,
    contentBlocks: options.contentBlocks,
    tokenUsage,
    timestamp,
  })

  broadcastSessionMessagesReload(options.sessionId)
}

function completeAssistantMessage(options: {
  sessionId: string
  assistantMessageId: string
  modelId: string
  contentBlocks: ContentBlock[]
  tokenUsage?: { prompt: number; completion: number; total: number } | null
}): void {
  finalizeAssistantMessage({
    sessionId: options.sessionId,
    assistantMessageId: options.assistantMessageId,
    contentBlocks: options.contentBlocks,
    status: 'completed',
    tokenUsage: options.tokenUsage,
  })
}

function failAssistantMessage(options: {
  sessionId: string
  assistantMessageId: string
  modelId: string
  taskId?: string
  error: unknown
  startedAt: number
  thinkingText?: string
}): void {
  const message = toErrorMessage(options.error, '长任务执行失败')
  const ipcError = {
    code: 'INTERNAL_ERROR' as const,
    message,
    retryable: true,
  }

  const task = options.taskId ? getAgentTask(options.taskId) : null
  const contentBlocks: ContentBlock[] = task
    ? buildTaskAssistantContentBlocks(task, options.thinkingText)
    : options.thinkingText?.trim()
      ? [
          { type: 'thinking', text: options.thinkingText.trim() },
          { type: 'text', text: message },
        ]
      : [{ type: 'text', text: message }]

  if (
    task &&
    contentBlocks.length >= 1 &&
    contentBlocks[contentBlocks.length - 1]?.type === 'text'
  ) {
    const last = contentBlocks[contentBlocks.length - 1]
    if (last?.type === 'text') {
      contentBlocks[contentBlocks.length - 1] = {
        type: 'text',
        text: `${last.text}\n\n⚠️ ${message}`,
      }
    }
  }

  finalizeAssistantMessage({
    sessionId: options.sessionId,
    assistantMessageId: options.assistantMessageId,
    contentBlocks,
    status: 'failed',
    error: ipcError,
    timestamp: options.startedAt,
    tokenUsage: taskTokenUsage(options.taskId) ?? undefined,
  })
}

export function skipExtraAssistantMessages(options: {
  sessionId: string
  assistantMessageIds: string[]
}): void {
  const emptyBlocks: ContentBlock[] = [{ type: 'text', text: '' }]

  for (const messageId of options.assistantMessageIds) {
    getMessageRepository().update(messageId, {
      status: 'aborted',
      content: '',
      contentBlocks: emptyBlocks,
    })

    emitStreamEvent({
      type: 'message.done',
      sessionId: options.sessionId,
      messageId,
      contentBlocks: emptyBlocks,
      tokenUsage: null,
      timestamp: Date.now(),
    })
  }
}

async function runTaskOrchestrationWithChat(options: {
  taskId: string
  sessionId: string
  assistantMessageId: string
  modelId: string
  abortControllers: Map<string, AbortController>
  /** When set, may reset terminal tasks for a new goal. When omitted, keep current history. */
  userText?: string
  skipPlan?: boolean
  logLabel: string
}): Promise<void> {
  const controller = new AbortController()
  options.abortControllers.set(options.assistantMessageId, controller)
  const startedAt = Date.now()
  let thinkingText = ''
  let baselineTokens = 0

  try {
    if (typeof options.userText === 'string') {
      // Quick-rule steps are checked against the tools the servers really offer.
      // Connect them first; right after app start nothing is connected yet.
      const existing = getAgentTask(options.taskId)
      if (existing) {
        try {
          await prepareTaskToolRuntime(existing)
        } catch (error) {
          logStructured(
            'task-runtime',
            'warn',
            `task tool runtime pre-check failed: taskId=${existing.id} error=${toErrorMessage(error, 'unknown')}`,
          )
        }
      }
    }
    const prepared =
      typeof options.userText === 'string'
        ? prepareTaskForChatSend(options.taskId, options.userText)
        : getAgentTask(options.taskId)
    if (!prepared) {
      throw new Error('任务不存在')
    }

    logStructured(
      'task-runtime',
      'info',
      `${options.logLabel} started: taskId=${prepared.id} sessionId=${options.sessionId}`,
    )

    baselineTokens = prepared.budget.used.total ?? 0
    const macroSummary =
      typeof prepared.metadata?.branchMacroSummary === 'string'
        ? prepared.metadata.branchMacroSummary.trim()
        : ''
    const progress = createTaskChatProgressPublisher({
      sessionId: options.sessionId,
      assistantMessageId: options.assistantMessageId,
      modelId: options.modelId,
      taskId: prepared.id,
      baselineTokens,
      initialThinkingLine: macroSummary
        ? `· ${macroSummary}（跳过规划模型）`
        : undefined,
    })
    const unsubscribe = subscribeTaskEvents((event) => {
      progress.appendEvent(event)
    }, { taskId: prepared.id })

    let task: ReturnType<typeof getAgentTask>
    try {
      const skipPlan =
        options.skipPlan ?? (prepared.history.length > 0 && prepared.history.some(
          (step) => step.status === 'pending' && step.kind === 'tool',
        ))
      task = await awaitTaskRun(prepared.id, {
        workerId: `chat-${options.assistantMessageId.slice(0, 8)}`,
        signal: controller.signal,
        skipPlan,
      })
    } finally {
      unsubscribe()
      progress.flush()
    }

    thinkingText = progress.getThinkingText()
    const thinkingMeta = progress.getThinkingMeta()
    let contentBlocks = buildTaskAssistantContentBlocks(task, thinkingText, thinkingMeta)
    // If history-derived tools are empty but the live progress publisher saw tools,
    // keep those cards so the bubble still shows「已执行工具」.
    if (!contentBlocks.some((block) => block.type === 'tool')) {
      const liveTools = progress.getToolBlocks()
      if (liveTools.length > 0) {
        contentBlocks = [
          ...liveTools,
          ...contentBlocks.filter((block) => block.type !== 'tool'),
        ]
      }
    }
    const tokenUsage = progress.getTokenUsage() ?? taskTokenUsage(task.id, baselineTokens)
    if (task.status === 'failed') {
      const reason = readTaskFailureReason(task) ?? '任务失败'
      finalizeAssistantMessage({
        sessionId: options.sessionId,
        assistantMessageId: options.assistantMessageId,
        contentBlocks,
        status: 'failed',
        error: { code: 'INTERNAL_ERROR', message: reason, retryable: true },
        tokenUsage,
      })
    } else {
      completeAssistantMessage({
        sessionId: options.sessionId,
        assistantMessageId: options.assistantMessageId,
        modelId: options.modelId,
        contentBlocks,
        tokenUsage,
      })
    }

    logStructured(
      'task-runtime',
      'info',
      `${options.logLabel} finished: taskId=${task.id} status=${task.status}`,
    )
  } catch (error) {
    if (error instanceof TaskWorkerAbortedError) {
      const task = getAgentTask(options.taskId)
      if (task && (task.status === 'paused' || task.status === 'cancelled')) {
        completeAssistantMessage({
          sessionId: options.sessionId,
          assistantMessageId: options.assistantMessageId,
          modelId: options.modelId,
          contentBlocks: buildTaskAssistantContentBlocks(task, thinkingText),
          tokenUsage: taskTokenUsage(task.id, baselineTokens),
        })
        return
      }
    }

    logStructured(
      'task-runtime',
      'error',
      `${options.logLabel} failed: taskId=${options.taskId} error=${toErrorMessage(error, '长任务执行失败')}`,
    )
    failAssistantMessage({
      sessionId: options.sessionId,
      assistantMessageId: options.assistantMessageId,
      modelId: options.modelId,
      taskId: options.taskId,
      error,
      startedAt,
      thinkingText,
    })
  } finally {
    options.abortControllers.delete(options.assistantMessageId)
  }
}

export async function runChatTaskOrchestration(options: {
  taskId: string
  sessionId: string
  assistantMessageId: string
  modelId: string
  userText: string
  abortControllers: Map<string, AbortController>
}): Promise<void> {
  return runTaskOrchestrationWithChat({
    ...options,
    logLabel: 'chat task orchestration',
  })
}

/** Continue a failed task without wiping history; stream progress into a new assistant message. */
export async function runChatTaskContinueOrchestration(options: {
  taskId: string
  sessionId: string
  assistantMessageId: string
  modelId: string
  abortControllers: Map<string, AbortController>
}): Promise<void> {
  return runTaskOrchestrationWithChat({
    ...options,
    skipPlan: true,
    logLabel: 'chat task continue',
  })
}
