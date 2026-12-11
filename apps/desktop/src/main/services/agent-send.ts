import { fireAndForget } from '../lib/fire-and-forget'
import { randomUUID } from 'node:crypto'
import {
  buildStoredUserContent,
  buildMessageTaskMetadata,
  MessageSendInputSchema,
  isAssistantLibSession,
  isDefaultSessionTitle,
  parseSessionActiveTaskId,
  resolveLongTaskAttachment,
} from '@toolman/shared'
import { createMessageRepository, createSessionRepository, runInTransaction } from '@toolman/db'

import { getMessageRepository, getSessionRepository } from '../db/repos'
import { getDatabase } from '../bootstrap/database'
import { logStructured } from './structured-log.service'
import { getAssistantRow } from './assistant.service'
import { runGeneration } from './agent-generation.service'
import { getP2pDeviceInfo } from './p2p/p2p-device-identity.service'
import { persistRepairedSessionProxyMetadata, resolveProxyMetaForSend } from './p2p/p2p-group-agent-proxy.service'
import { relayProxySendMessage } from './p2p/p2p-agent-relay.service'
import { stageUserContentBlocks } from './resolve-user-content-blocks.service'
import { isDocumentOcrEnabled } from './runtime-app-settings.service'
import { toErrorMessage } from '@toolman/shared'
import { broadcastStreamEvent, broadcastSessionMessagesReload } from './stream-broadcast'
import { abortControllers } from './agent-state'
import {
  runChatTaskOrchestration,
  skipExtraAssistantMessages,
} from './task-runtime/chat-task-send.service'
import { clearStaleTerminalSessionBinding } from './task-runtime/session-bind'
import { createTask } from './task-runtime/task-runtime.service'
import { getAgentTask } from './task-runtime/store'

function readPriorAssistantText(sessionId: string): string | null {
  const rows = getMessageRepository().list({ sessionId, limit: 60 })
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const message = rows[index]
    if (!message || message.role !== 'assistant') continue
    const fromContent = String(message.content ?? '').trim()
    if (fromContent) return fromContent
    const blocks = message.contentBlocks
    if (!Array.isArray(blocks)) continue
    const parts: string[] = []
    for (const block of blocks) {
      if (!block || typeof block !== 'object') continue
      const typed = block as { type?: string; text?: string; progress?: { summaryLine?: string } }
      if (typed.type === 'text' && typeof typed.text === 'string' && typed.text.trim()) {
        parts.push(typed.text.trim())
      } else if (
        typed.type === 'task_progress' &&
        typeof typed.progress?.summaryLine === 'string' &&
        typed.progress.summaryLine.trim()
      ) {
        parts.push(typed.progress.summaryLine.trim())
      }
      // Omit thinking from prior context — it inflates SketchUp long-task goals.
    }
    const joined = parts.join('\n').trim()
    if (joined) return joined
  }
  return null
}
import {
  deriveSessionTitle,
  parseAssistantRuntime,
  relayGenerationMcpServerIds,
  resolveRuntimeMcpServerIds,
  shouldEnableTools,
} from './agent-runtime'

export async function sendMessage(input: unknown) {
  const raw = input && typeof input === 'object' ? (input as Record<string, unknown>) : {}
  const isRelayExecution = raw.__p2pAgentRelayExecution === true
  const data = MessageSendInputSchema.parse(input)
  const sessions = getSessionRepository()

  const session = sessions.findRowById(data.sessionId)
  if (!session) {
    throw new Error('Session not found')
  }

  let proxyMeta: Awaited<ReturnType<typeof resolveProxyMetaForSend>> = null
  const assistant = session.assistantId ? getAssistantRow(session.assistantId) : null

  if (!isRelayExecution) {
    proxyMeta = resolveProxyMetaForSend(session.metadataJson, assistant)
    if (proxyMeta) {
      persistRepairedSessionProxyMetadata(session.id, session.metadataJson, proxyMeta)
    } else if (assistant?.parameters?.p2pGroupProxy) {
      logStructured('p2p', 'warn', `group proxy assistant without relay metadata: sessionId=${session.id} assistantId=${assistant.id}`)
    }
  }

  const localDeviceId = getP2pDeviceInfo().deviceId
  const isGroupProxyClient =
    !isRelayExecution && proxyMeta && proxyMeta.permission === 'callable'

  if (isGroupProxyClient && proxyMeta) {
    logStructured('p2p', 'info', `group proxy send: sessionId=${data.sessionId} ownerDeviceId=${proxyMeta.ownerDeviceId} sourceSessionId=${proxyMeta.sourceSessionId} local=${proxyMeta.ownerDeviceId === localDeviceId}`)
  }

  const runtime = parseAssistantRuntime(assistant, session.workspaceId, {
    skipDefaultIntegrations: isRelayExecution,
  })
  const memoryEnabled = data.options?.memoryEnabled ?? false
  const kbEnabled = data.options?.kbEnabled ?? false

  const modelIds =
    data.modelIds ??
    (isGroupProxyClient && proxyMeta?.referencedModelId
      ? [proxyMeta.referencedModelId]
      : assistant
        ? [assistant.modelId]
        : [])
  if (modelIds.length === 0) {
    throw new Error('No model configured for this session')
  }

  const stagedBlocks = await stageUserContentBlocks(data.contentBlocks)
  const userText = buildStoredUserContent(stagedBlocks)
  const resolvedMcpServerIds = resolveRuntimeMcpServerIds(
    runtime.skillIds,
    data.options?.mcpServerIds ?? runtime.mcpServerIds,
  )
  const mcpServerIds = isRelayExecution
    ? relayGenerationMcpServerIds(resolvedMcpServerIds, stagedBlocks)
    : resolvedMcpServerIds

  let taskId = data.options?.taskId
  let orchestrationUserText = userText
  const priorAssistantText = readPriorAssistantText(data.sessionId)
  const hasSketchUpMcp = resolvedMcpServerIds.some((id) =>
    /sketchup/i.test(String(id)),
  )
  let sessionMetadata: Record<string, unknown> = {}
  try {
    sessionMetadata =
      typeof session.metadataJson === 'string' && session.metadataJson.trim()
        ? (JSON.parse(session.metadataJson) as Record<string, unknown>)
        : {}
  } catch {
    sessionMetadata = {}
  }
  const boundTaskId = parseSessionActiveTaskId(sessionMetadata)
  const boundTask = boundTaskId ? getAgentTask(boundTaskId) : null
  const attachment = resolveLongTaskAttachment({
    userText,
    priorAssistantText,
    hasSketchUpMcp,
    autonomousMode: Boolean(
      assistant?.parameters &&
        typeof assistant.parameters === 'object' &&
        (assistant.parameters as { autonomousMode?: unknown }).autonomousMode,
    ),
    longTaskFlag: data.options?.longTask === true,
    explicitTaskId: taskId,
    activeTask: boundTask ? { id: boundTask.id, status: boundTask.status } : null,
  })
  if (attachment.attach) {
    orchestrationUserText = attachment.goal
    if (!taskId && attachment.preferExistingTaskId) {
      taskId = attachment.preferExistingTaskId
    }
    // Fresh SketchUp modeling must not stay glued to a prior failed/completed binding.
    if (!attachment.reuseSessionTask) {
      clearStaleTerminalSessionBinding(data.sessionId)
    }
    if (!taskId) {
      try {
        const task = createTask({
          workspaceId: session.workspaceId,
          sessionId: data.sessionId,
          assistantId: session.assistantId ?? undefined,
          title: userText.trim().slice(0, 80) || (attachment.domainId === 'sketchup' ? 'SketchUp 建模' : '长任务'),
          goal: orchestrationUserText,
        })
        taskId = task.id
        logStructured(
          'task-runtime',
          'warn',
          `auto-attached long task on send: domain=${attachment.domainId ?? 'generic'} taskId=${taskId} sessionId=${data.sessionId}`,
        )
      } catch (error) {
        logStructured(
          'task-runtime',
          'warn',
          `auto-attach long task failed: ${toErrorMessage(error, 'createTask failed')}`,
        )
      }
    } else {
      logStructured(
        'task-runtime',
        'warn',
        `long task attach using existing taskId=${taskId} domain=${attachment.domainId ?? 'generic'} continue=${Boolean(attachment.continueIntent)} branchOnly=${Boolean(attachment.branchOnlyEdit)} sessionId=${data.sessionId}`,
      )
    }
  } else {
    logStructured(
      'task-runtime',
      'info',
      `long task not attached (L1): hasSketchUpMcp=${hasSketchUpMcp} autonomous=${Boolean(
        assistant?.parameters &&
          typeof assistant.parameters === 'object' &&
          (assistant.parameters as { autonomousMode?: unknown }).autonomousMode,
      )} sessionId=${data.sessionId}`,
    )
  }
  if (!taskId && clearStaleTerminalSessionBinding(data.sessionId)) {
    broadcastSessionMessagesReload(data.sessionId)
  }

  const userMessageMetadata = taskId ? buildMessageTaskMetadata(taskId) : undefined

  const userMessageId = randomUUID()
  const assistantMessageIds: string[] = modelIds.map(() => randomUUID())

  runInTransaction(getDatabase(), (tx) => {
    const sessions = createSessionRepository(tx)
    const messages = createMessageRepository(tx)

    // Never auto-rename classroom course topics from the first user message
    // (e.g.「开始上课…」); those titles come from the course name.
    if (
      isDefaultSessionTitle(session.title) &&
      session.messageCount === 0 &&
      !isAssistantLibSession(session.metadata)
    ) {
      sessions.update(session.id, { title: deriveSessionTitle(userText) })
    }

    messages.createWithId({
      id: userMessageId,
      sessionId: data.sessionId,
      role: 'user',
      content: userText,
      contentBlocks: stagedBlocks,
      status: 'completed',
      touchSession: false,
      metadata: userMessageMetadata,
    })

    for (let i = 0; i < modelIds.length; i++) {
      messages.createWithId({
        id: assistantMessageIds[i]!,
        sessionId: data.sessionId,
        parentMessageId: userMessageId,
        role: 'assistant',
        modelId: modelIds[i],
        content: '',
        contentBlocks: isRelayExecution
          ? [{ type: 'thinking', text: '正在准备回复…\n' }]
          : [{ type: 'text', text: '' }],
        status: 'streaming',
        touchSession: false,
      })
    }

    sessions.touch(data.sessionId, 1 + modelIds.length)
  })

  if (isGroupProxyClient && proxyMeta) {
    const assistantMessageId = assistantMessageIds[0]!
    void relayProxySendMessage({
      proxy: proxyMeta,
      sessionId: data.sessionId,
      contentBlocks: stagedBlocks,
      modelIds,
      memberUserMessageId: userMessageId,
      memberAssistantMessageId: assistantMessageId,
    }).catch((error) => {
      const errMessage = toErrorMessage(error, '发送消息失败')
      const ipcError = {
        code: 'INTERNAL_ERROR' as const,
        message: errMessage,
        retryable: true,
      }
      getMessageRepository().update(assistantMessageId, {
        status: 'failed',
        error: ipcError,
      })
      broadcastStreamEvent({
        type: 'message.error',
        sessionId: data.sessionId,
        messageId: assistantMessageId,
        error: ipcError,
        timestamp: Date.now(),
      })
    })
    return { userMessageId, assistantMessageIds, userContentBlocks: stagedBlocks }
  }

  if (taskId) {
    skipExtraAssistantMessages({
      sessionId: data.sessionId,
      assistantMessageIds: assistantMessageIds.slice(1),
    })

    fireAndForget(
      'agent',
      runChatTaskOrchestration({
      taskId,
      sessionId: data.sessionId,
      assistantMessageId: assistantMessageIds[0]!,
      modelId: modelIds[0]!,
      userText: orchestrationUserText,
      abortControllers,
    }),
    )

    return { userMessageId, assistantMessageIds, userContentBlocks: stagedBlocks }
  }

  for (let i = 0; i < modelIds.length; i++) {
    const assistantMessageId = assistantMessageIds[i]!
    const modelId = modelIds[i]!

    fireAndForget(
      'agent',
      runGeneration({
      sessionId: data.sessionId,
      assistantMessageId,
      userMessageId,
      modelId,
      assistant,
      workspaceId: session.workspaceId,
      userText,
      userContentBlocks: stagedBlocks,
      enableTools: shouldEnableTools(data.options, assistant, mcpServerIds, stagedBlocks),
      mcpServerIds,
      abortControllers,
      sendOptions: {
        webSearchEnabled: data.options?.webSearchEnabled,
        webSearchProvider: data.options?.webSearchProvider,
        memoryEnabled,
        memoryRetentionDays: data.options?.memoryRetentionDays,
        kbEnabled,
        kbIds: data.options?.kbIds,
        kbTopK: data.options?.kbTopK,
        kbScoreThreshold: data.options?.kbScoreThreshold,
        documentOcrEnabled: data.options?.documentOcrEnabled ?? isDocumentOcrEnabled(),
        isHeartbeat: data.options?.isHeartbeat,
        isChannelMessage: data.options?.isChannelMessage,
        skipDefaultIntegrations: isRelayExecution,
      },
    }),
    )
  }

  return { userMessageId, assistantMessageIds, userContentBlocks: stagedBlocks }
}
