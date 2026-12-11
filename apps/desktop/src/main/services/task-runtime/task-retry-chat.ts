import { randomUUID } from 'node:crypto'

import { createMessageRepository, createSessionRepository, runInTransaction } from '@toolman/db'
import { buildMessageTaskMetadata, type AgentTask } from '@toolman/shared'

import { getDatabase } from '../../bootstrap/database'
import { fireAndForget } from '../../lib/fire-and-forget'
import { abortControllers } from '../agent-state'
import { logStructured } from '../structured-log.service'
import { runChatTaskContinueOrchestration } from './chat-task-send-stream'
import { resolveTaskExecutorModelId } from './resolve-models'
import { bindTaskToSession } from './session-bind'
import { getAgentTask } from './store'

function resolveModelId(task: AgentTask): string {
  return (
    task.executorModelId?.trim() ||
    resolveTaskExecutorModelId({ assistantId: task.assistantId }) ||
    'unknown'
  )
}

/**
 * Create a visible chat turn for "继续未完成步骤" and stream task progress into it.
 */
export function startChatAttachedTaskRetry(taskId: string): { assistantMessageId: string } | null {
  const task = getAgentTask(taskId)
  if (!task?.sessionId) {
    logStructured(
      'task-runtime',
      'warn',
      `task retry has no sessionId; chat will not update: ${taskId}`,
    )
    return null
  }

  const sessionId = task.sessionId
  const modelId = resolveModelId(task)
  const userMessageId = randomUUID()
  const assistantMessageId = randomUUID()
  const userText = '继续未完成步骤'
  const taskMeta = buildMessageTaskMetadata(task.id)

  try {
    bindTaskToSession(sessionId, task.id)
  } catch {
    // Binding may already exist or session missing — orchestration still proceeds.
  }

  runInTransaction(getDatabase(), (tx) => {
    const sessions = createSessionRepository(tx)
    const messages = createMessageRepository(tx)

    messages.createWithId({
      id: userMessageId,
      sessionId,
      role: 'user',
      content: userText,
      contentBlocks: [{ type: 'text', text: userText }],
      status: 'completed',
      touchSession: false,
      metadata: taskMeta,
    })

    messages.createWithId({
      id: assistantMessageId,
      sessionId,
      parentMessageId: userMessageId,
      role: 'assistant',
      modelId,
      content: '',
      contentBlocks: [{ type: 'text', text: '' }],
      status: 'streaming',
      touchSession: false,
      metadata: taskMeta,
    })

    sessions.touch(sessionId, 2)
  })

  // Do not broadcastSessionMessagesReload before orchestration — an empty
  // streaming assistant row would clobber in-flight thinking/tool deltas.

  fireAndForget(
    'task-runtime',
    runChatTaskContinueOrchestration({
      taskId: task.id,
      sessionId,
      assistantMessageId,
      modelId,
      abortControllers,
    }),
  )

  return { assistantMessageId }
}
