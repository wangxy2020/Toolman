import { useCallback, useMemo, useState, type Dispatch, type SetStateAction } from 'react'
import {
  IpcChannel,
  resolveAssistantLibTeachingRuntime,
  resolveLongTaskAttachment,
  type Assistant,
  type ContentBlock,
  type Message,
  type Provider,
  type TaskStatus,
} from '@toolman/shared'
import { resolveEffectiveChatModelIds } from './model-utils'
import { getBlocksText } from './message-utils'
import { isGroupProxySession } from '../group/group-agent-utils'
import { resolveAssistantKbEnabled, type AppSettings } from '../settings/app-settings'
import type { useSessionManager } from './useSessionManager'
import {
  getAssistantMcpServerIds,
  getAssistantSkillIds,
  resolveChatEnableTools,
} from './useChat-utils'
import type { ChatStreamingRefs } from './useChatMessageRefs'
import {
  sendEditedUserMessage,
  sendNewUserMessage,
  type ChatSendContext,
} from './useChatSendOperations'

type SessionManager = ReturnType<typeof useSessionManager>

export type ChatSendOptions = {
  enableTools: boolean
  webSearchEnabled?: boolean
  webSearchProvider?: AppSettings['webSearchProvider']
  kbEnabled?: boolean
  kbIds?: string[]
  kbTopK?: number
  kbScoreThreshold?: number
  memoryEnabled?: boolean
  memoryRetentionDays?: number
  mcpServerIds: string[]
  documentOcrEnabled?: boolean
  taskId?: string
}

export function buildSendOptions(
  session: SessionManager,
  assistants: Assistant[],
  appSettings: AppSettings | undefined,
  contentBlocks?: ContentBlock[],
): ChatSendOptions {
  const activeAssistant = (() => {
    const assistantId = session.activeSession?.assistantId
    if (assistantId) {
      return assistants.find((assistant) => assistant.id === assistantId) ?? null
    }
    return assistants.find((assistant) => assistant.isPinned) ?? assistants[0] ?? null
  })()

  const mcpServerIds = getAssistantMcpServerIds(activeAssistant)
  const skillIds = getAssistantSkillIds(activeAssistant)
  const teachingRuntime = resolveAssistantLibTeachingRuntime({
    sessionMetadata: session.activeSession?.metadata,
    assistantParameters: activeAssistant?.parameters as Record<string, unknown> | undefined,
  })
  const courseKbIds = teachingRuntime.kbIds

  return {
    enableTools: resolveChatEnableTools(mcpServerIds, skillIds, contentBlocks ?? []),
    webSearchEnabled: appSettings?.webSearchEnabled,
    webSearchProvider: appSettings?.webSearchProvider,
    kbEnabled: appSettings
      ? resolveAssistantKbEnabled(appSettings, activeAssistant?.id)
      : false,
    kbIds: courseKbIds?.length ? courseKbIds : activeAssistant?.parameters.kbIds,
    kbTopK: activeAssistant?.parameters.kbTopK,
    kbScoreThreshold: activeAssistant?.parameters.kbScoreThreshold,
    memoryEnabled: appSettings?.memoryEnabled,
    memoryRetentionDays: appSettings?.memoryRetentionDays,
    mcpServerIds,
    documentOcrEnabled: appSettings?.documentOcrEnabled,
  }
}

export function useChatSend(
  session: SessionManager,
  streamingRefs: ChatStreamingRefs,
  deps: {
    assistants: Assistant[]
    providers: Provider[]
    selectedModelIds: string[]
    appSettings?: AppSettings
    messages: Message[]
    setMessages: Dispatch<SetStateAction<Message[]>>
    loadMessages: (sessionId: string) => Promise<void>
    editingUserMessageId: string | null
    setEditingUserMessageId: (id: string | null) => void
    setError: (msg: string | null) => void
  },
) {
  const {
    assistants,
    providers,
    selectedModelIds,
    appSettings,
    messages,
    setMessages,
    loadMessages,
    editingUserMessageId,
    setEditingUserMessageId,
    setError,
  } = deps

  const [sending, setSending] = useState(false)
  const { streamingIds } = streamingRefs

  const activeAssistant = useMemo(() => {
    const assistantId = session.activeSession?.assistantId
    if (assistantId) {
      return assistants.find((assistant) => assistant.id === assistantId) ?? null
    }
    return assistants.find((assistant) => assistant.isPinned) ?? assistants[0] ?? null
  }, [assistants, session.activeSession?.assistantId])

  const groupProxyMode = useMemo(
    () => isGroupProxySession(session.activeSession),
    [session.activeSession],
  )

  const effectiveModelIds = useMemo(
    () =>
      resolveEffectiveChatModelIds({
        activeSession: session.activeSession,
        activeAssistant,
        providers,
        selectedModelIds,
        groupProxyMode,
      }),
    [activeAssistant, groupProxyMode, providers, selectedModelIds, session.activeSession],
  )

  const buildSendOptionsForSession = useCallback(
    (contentBlocks?: ContentBlock[]) =>
      buildSendOptions(session, assistants, appSettings, contentBlocks),
    [session, assistants, appSettings],
  )

  const sendMessage = useCallback(
    async (
      contentBlocks: ContentBlock[],
      options?: { enableTools?: boolean; taskId?: string; longTask?: boolean },
    ) => {
      const text = getBlocksText(contentBlocks)
      const hasImages = contentBlocks.some((block) => block.type === 'image')
      const hasFiles = contentBlocks.some((block) => block.type === 'file')
      if (
        !session.activeSessionId ||
        (!text.trim() && !hasImages && !hasFiles) ||
        effectiveModelIds.length === 0
      ) {
        return
      }

      const ctx: ChatSendContext = {
        session,
        streamingRefs,
        effectiveModelIds,
        messages,
        setMessages,
        setSending,
        setError,
        loadMessages,
        setEditingUserMessageId,
        buildSendOptions: buildSendOptionsForSession,
      }

      if (editingUserMessageId) {
        await sendEditedUserMessage(
          ctx,
          editingUserMessageId,
          contentBlocks,
          buildSendOptionsForSession(contentBlocks),
        )
        return
      }

      setSending(true)
      setError(null)

      const sendAssistant = (() => {
        const assistantId = session.activeSession?.assistantId
        if (assistantId) {
          return assistants.find((assistant) => assistant.id === assistantId) ?? null
        }
        return assistants.find((assistant) => assistant.isPinned) ?? assistants[0] ?? null
      })()

      const mcpServerIds = getAssistantMcpServerIds(sendAssistant)
      const skillIds = getAssistantSkillIds(sendAssistant)
      const enableTools = resolveChatEnableTools(
        mcpServerIds,
        skillIds,
        contentBlocks,
        options?.enableTools,
      )

      const baseOptions = buildSendOptionsForSession(contentBlocks)

      let taskId = options?.taskId
      const priorAssistant = [...messages].reverse().find((message) => message.role === 'assistant')
      const priorAssistantText = priorAssistant
        ? getBlocksText(priorAssistant.contentBlocks)
        : undefined
      const hasSketchUpMcp = (sendAssistant?.parameters?.mcpServerIds ?? []).some((id) =>
        /sketchup/i.test(String(id)),
      )
      const workspaceId = session.activeSession?.workspaceId
      const sessionId = session.activeSessionId
      let activeTask: { id: string; status: TaskStatus } | null = null
      if (workspaceId && sessionId) {
        const { getSessionLongTask } = await import('./long-task-ensure')
        const existing = await getSessionLongTask(workspaceId, sessionId)
        if (existing) activeTask = { id: existing.id, status: existing.status }
      }
      const attachment = resolveLongTaskAttachment({
        userText: text,
        priorAssistantText,
        hasSketchUpMcp,
        autonomousMode: Boolean(sendAssistant?.parameters?.autonomousMode),
        longTaskFlag: options?.longTask === true,
        explicitTaskId: taskId,
        activeTask,
      })

      if (!taskId && attachment.attach && workspaceId && sessionId) {
        const { ensureLongTaskForSession } = await import('./long-task-ensure')
        taskId =
          (await ensureLongTaskForSession({
            workspaceId,
            sessionId,
            assistantId: sendAssistant?.id,
            title: text.trim().slice(0, 80) || '长任务',
            goal: attachment.goal || undefined,
            reuseSessionTask: attachment.reuseSessionTask,
            preferTaskId: attachment.preferExistingTaskId,
          })) ??
          attachment.preferExistingTaskId ??
          undefined
      }

      // Keep course kbIds from buildSendOptions — do not overwrite with the
      // shared classroom agent's global knowledge bases.
      await sendNewUserMessage(ctx, contentBlocks, {
        ...baseOptions,
        enableTools,
        ...(taskId ? { taskId } : {}),
      })
    },
    [
      session,
      effectiveModelIds,
      assistants,
      messages,
      buildSendOptionsForSession,
      loadMessages,
      editingUserMessageId,
      setEditingUserMessageId,
      setError,
      setMessages,
      streamingRefs,
    ],
  )

  const abortStreaming = useCallback(async () => {
    if (!session.activeSessionId) return

    streamingIds.current.clear()
    setSending(false)

    await window.api.invoke(IpcChannel.MessageAbortSession, {
      sessionId: session.activeSessionId,
    })
  }, [session.activeSessionId, streamingIds])

  return {
    sending,
    setSending,
    sendMessage,
    abortStreaming,
    buildSendOptionsForSession,
    activeAssistant,
    groupProxyMode,
    effectiveModelIds,
  }
}
