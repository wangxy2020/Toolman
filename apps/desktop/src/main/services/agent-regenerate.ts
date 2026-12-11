import { randomUUID } from 'node:crypto'
import {
  buildStoredUserContent,
  ContentBlockSchema,
  MessageEditUserInputSchema,
  MessageRegenerateInputSchema,
  parseMessageTaskId,
  resolveLongTaskAttachment,
} from '@toolman/shared'

import { createMessageRepository, createSessionRepository, runInTransaction } from '@toolman/db'

import { getMessageRepository, getSessionRepository } from '../db/repos'
import { getDatabase } from '../bootstrap/database'
import { getAssistantRow } from './assistant.service'
import { dispatchAssistantResponse } from './agent-dispatch'
import { stageUserContentBlocks } from './resolve-user-content-blocks.service'
import { abortMessage } from './agent-state'
import { dispatchGroupProxyRelay, resolveCallableGroupProxyMeta } from './agent-group-proxy'
import {
  parseAssistantRuntime,
  resolveRuntimeMcpServerIds,
} from './agent-runtime'
import { createTask } from './task-runtime/task-runtime.service'
import { getAgentTask } from './task-runtime/store'
import { logStructured } from './structured-log.service'

function readMessageTaskId(metadataJson: string, optionsTaskId?: string): string | undefined {
  if (optionsTaskId?.trim()) return optionsTaskId.trim()
  try {
    const meta =
      typeof metadataJson === 'string' && metadataJson.trim()
        ? (JSON.parse(metadataJson) as Record<string, unknown>)
        : {}
    return parseMessageTaskId(meta)
  } catch {
    return undefined
  }
}

function resolveRegenerateTaskId(options: {
  userText: string
  metadataJson: string
  optionsTaskId?: string
  mcpServerIds: string[]
  workspaceId: string
  sessionId: string
  assistantId?: string
}): string | undefined {
  const taskId = readMessageTaskId(options.metadataJson, options.optionsTaskId)
  if (taskId && getAgentTask(taskId)) return taskId

  const hasSketchUpMcp = options.mcpServerIds.some((id) => /sketchup/i.test(String(id)))
  const attachment = resolveLongTaskAttachment({
    userText: options.userText,
    hasSketchUpMcp,
    explicitTaskId: taskId,
  })
  if (!attachment.attach) return taskId

  if (attachment.preferExistingTaskId && getAgentTask(attachment.preferExistingTaskId)) {
    return attachment.preferExistingTaskId
  }

  try {
    const task = createTask({
      workspaceId: options.workspaceId,
      sessionId: options.sessionId,
      assistantId: options.assistantId,
      title: options.userText.trim().slice(0, 80) || 'SketchUp 建模',
      goal: attachment.goal,
    })
    logStructured(
      'task-runtime',
      'warn',
      `regenerate auto-attached long task: domain=${attachment.domainId ?? 'generic'} taskId=${task.id}`,
    )
    return task.id
  } catch (error) {
    logStructured(
      'task-runtime',
      'warn',
      `regenerate auto-attach failed: ${error instanceof Error ? error.message : String(error)}`,
    )
    return taskId
  }
}

export async function regenerateMessage(input: unknown) {
  const data = MessageRegenerateInputSchema.parse(input)
  const sessions = getSessionRepository()
  const messages = getMessageRepository()

  const session = sessions.findRowById(data.sessionId)
  if (!session) {
    throw new Error('Session not found')
  }

  const assistantRow = messages.findRowById(data.messageId)
  if (
    !assistantRow ||
    assistantRow.sessionId !== data.sessionId ||
    assistantRow.role !== 'assistant'
  ) {
    throw new Error('Assistant message not found')
  }

  abortMessage({ sessionId: data.sessionId, messageId: data.messageId })

  const allRows = messages.listRows({ sessionId: data.sessionId })
  const cutoff = assistantRow.createdAt.getTime()
  const deleteIds = allRows
    .filter((row) => row.createdAt.getTime() >= cutoff)
    .map((row) => row.id)

  for (const id of deleteIds) {
    abortMessage({ sessionId: data.sessionId, messageId: id })
  }

  const userRow = assistantRow.parentMessageId
    ? messages.findRowById(assistantRow.parentMessageId)
    : null
  if (!userRow || userRow.role !== 'user') {
    throw new Error('Parent user message not found')
  }

  const storedUserBlocks = ContentBlockSchema.array().parse(
    JSON.parse(userRow.contentBlocksJson),
  )
  const userContentBlocks = await stageUserContentBlocks(storedUserBlocks)
  const userText = buildStoredUserContent(userContentBlocks)

  if (JSON.stringify(storedUserBlocks) !== JSON.stringify(userContentBlocks)) {
    messages.update(userRow.id, {
      content: userText,
      contentBlocks: userContentBlocks,
    })
  }
  const assistant = session.assistantId ? getAssistantRow(session.assistantId) : null
  const runtime = parseAssistantRuntime(assistant, session.workspaceId)
  const mcpServerIds = resolveRuntimeMcpServerIds(
    runtime.skillIds,
    data.options?.mcpServerIds ?? runtime.mcpServerIds,
  )

  const modelIds =
    data.modelIds ??
    (assistantRow.modelId ? [assistantRow.modelId] : assistant ? [assistant.modelId] : [])
  if (modelIds.length === 0) {
    throw new Error('No model configured for regeneration')
  }

  const assistantMessageIds = modelIds.map(() => randomUUID())

  runInTransaction(getDatabase(), (tx) => {
    const sessions = createSessionRepository(tx)
    const txMessages = createMessageRepository(tx)

    txMessages.deleteMany(deleteIds, { touchSession: false })

    for (let i = 0; i < modelIds.length; i++) {
      txMessages.createWithId({
        id: assistantMessageIds[i]!,
        sessionId: data.sessionId,
        parentMessageId: userRow.id,
        role: 'assistant',
        modelId: modelIds[i],
        content: '',
        contentBlocks: [{ type: 'text', text: '' }],
        status: 'streaming',
        touchSession: false,
      })
    }

    sessions.touch(data.sessionId, modelIds.length - deleteIds.length)
  })

  const proxyMeta = resolveCallableGroupProxyMeta(session, assistant)
  if (proxyMeta) {
    dispatchGroupProxyRelay({
      proxyMeta,
      sessionId: data.sessionId,
      contentBlocks: userContentBlocks,
      modelIds,
      userMessageId: userRow.id,
      assistantMessageId: assistantMessageIds[0]!,
    })
    return {
      userMessageId: userRow.id,
      assistantMessageIds,
      userContentBlocks,
    }
  }

  const taskId = resolveRegenerateTaskId({
    userText,
    metadataJson: userRow.metadataJson,
    optionsTaskId: data.options?.taskId,
    mcpServerIds,
    workspaceId: session.workspaceId,
    sessionId: data.sessionId,
    assistantId: session.assistantId ?? undefined,
  })

  dispatchAssistantResponse({
    taskId,
    sessionId: data.sessionId,
    assistantMessageIds,
    modelIds,
    userMessageId: userRow.id,
    userText,
    userContentBlocks,
    assistant,
    workspaceId: session.workspaceId,
    mcpServerIds,
    sendOptions: data.options,
  })

  return { userMessageId: userRow.id, assistantMessageIds }
}

export async function editUserMessage(input: unknown) {
  const data = MessageEditUserInputSchema.parse(input)
  const sessions = getSessionRepository()
  const messages = getMessageRepository()

  const session = sessions.findRowById(data.sessionId)
  if (!session) {
    throw new Error('Session not found')
  }

  const userRow = messages.findRowById(data.messageId)
  if (!userRow || userRow.sessionId !== data.sessionId || userRow.role !== 'user') {
    throw new Error('User message not found')
  }

  const allRows = messages.listRows({ sessionId: data.sessionId })
  const cutoff = userRow.createdAt.getTime()
  const deleteIds = allRows
    .filter((row) => row.createdAt.getTime() >= cutoff && row.id !== userRow.id)
    .map((row) => row.id)

  for (const id of deleteIds) {
    abortMessage({ sessionId: data.sessionId, messageId: id })
  }

  const stagedBlocks = await stageUserContentBlocks(data.contentBlocks)
  const userText = buildStoredUserContent(stagedBlocks)

  const assistant = session.assistantId ? getAssistantRow(session.assistantId) : null
  const runtime = parseAssistantRuntime(assistant, session.workspaceId)
  const mcpServerIds = resolveRuntimeMcpServerIds(
    runtime.skillIds,
    data.options?.mcpServerIds ?? runtime.mcpServerIds,
  )

  const modelIds =
    data.modelIds ?? (assistant ? [assistant.modelId] : [])
  if (modelIds.length === 0) {
    throw new Error('No model configured for regeneration')
  }

  const assistantMessageIds = modelIds.map(() => randomUUID())

  runInTransaction(getDatabase(), (tx) => {
    const sessions = createSessionRepository(tx)
    const txMessages = createMessageRepository(tx)

    txMessages.update(userRow.id, {
      content: userText,
      contentBlocks: stagedBlocks,
    })

    txMessages.deleteMany(deleteIds, { touchSession: false })

    for (let i = 0; i < modelIds.length; i++) {
      txMessages.createWithId({
        id: assistantMessageIds[i]!,
        sessionId: data.sessionId,
        parentMessageId: userRow.id,
        role: 'assistant',
        modelId: modelIds[i],
        content: '',
        contentBlocks: [{ type: 'text', text: '' }],
        status: 'streaming',
        touchSession: false,
      })
    }

    sessions.touch(data.sessionId, modelIds.length - deleteIds.length)
  })

  const proxyMeta = resolveCallableGroupProxyMeta(session, assistant)
  if (proxyMeta) {
    dispatchGroupProxyRelay({
      proxyMeta,
      sessionId: data.sessionId,
      contentBlocks: stagedBlocks,
      modelIds,
      userMessageId: userRow.id,
      assistantMessageId: assistantMessageIds[0]!,
    })
    return {
      userMessageId: userRow.id,
      assistantMessageIds,
      userContentBlocks: stagedBlocks,
    }
  }

  const taskId = resolveRegenerateTaskId({
    userText,
    metadataJson: userRow.metadataJson,
    optionsTaskId: data.options?.taskId,
    mcpServerIds,
    workspaceId: session.workspaceId,
    sessionId: data.sessionId,
    assistantId: session.assistantId ?? undefined,
  })

  dispatchAssistantResponse({
    taskId,
    sessionId: data.sessionId,
    assistantMessageIds,
    modelIds,
    userMessageId: userRow.id,
    userText,
    userContentBlocks: stagedBlocks,
    assistant,
    workspaceId: session.workspaceId,
    mcpServerIds,
    sendOptions: data.options,
  })

  return {
    userMessageId: userRow.id,
    assistantMessageIds,
    userContentBlocks: stagedBlocks,
  }
}
