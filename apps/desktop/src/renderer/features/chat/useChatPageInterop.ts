import { useCallback, useEffect, useRef, useState } from 'react'
import {
  IpcChannel,
  UI_ASK_SELECTION_CHANNEL,
  type Assistant,
  type KnowledgeBase,
  type P2pWorkspace,
  type Workspace,
} from '@toolman/shared'
import { getEffectiveWorkingDirectory } from './workspace-utils'
import type { CodeEditorId } from './code-editor-options'
import type {
  OpenGroupKnowledgeMarkdownRequest,
  OpenGroupNoteRequest,
  SaveGroupNoteAsCopyRequest,
} from '../group/group-note-open'
import type { OpenGroupAgentSessionRequest } from '../group/group-agent-open'
import type { AppView } from '../../types/app-view'
import type { KnowledgeFilePanelItem } from '../knowledge/KnowledgeBaseFilePanel'
import { resolveKnowledgeAnalysisModelId } from '../knowledge/resolve-knowledge-analysis-model'
import { resolveKnowledgeAskAssistant } from '../knowledge/resolve-knowledge-ask-assistant'
import type { PendingAttachment } from './chat-attachments'
import { buildChatWithNoteDraft } from '../notes/notes-chat-draft'
import type { useChat } from './useChat'
import type { useNotes } from '../notes/useNotes'
import type { useP2pWorkspaces } from '../group/useP2pWorkspaces'
import type { useSystemPaths } from './useSystemPaths'
import type { AppSettings } from '../settings/app-settings'
import {
  bindAssistantKnowledgeBase,
  openGroupAgentSession,
  stageKnowledgeFilesForChat,
  updateAssistantModel,
  updateAssistantWorkingDirectory,
  updateWorkspaceSettings,
} from './chat-page-handlers'
import { isTranslationDocumentPath } from '../translation/translation-document-utils'

type ChatApi = ReturnType<typeof useChat>
type NotesApi = ReturnType<typeof useNotes>
type P2pWorkspacesApi = ReturnType<typeof useP2pWorkspaces>
type SystemPathsApi = ReturnType<typeof useSystemPaths>

export function useChatPageInterop(deps: {
  chat: ChatApi
  notes: NotesApi
  p2pWorkspaces: P2pWorkspacesApi
  systemPaths: SystemPathsApi
  workspaceId: string | null
  workspace: Workspace | null
  setWorkspace: (workspace: Workspace) => void
  setActiveView: (view: AppView) => void
  activeAssistant?: Assistant
  activeKnowledgeBase?: KnowledgeBase | null
  appSettings?: AppSettings
  updateAppSettings?: (patch: Partial<AppSettings>) => void
}) {
  const {
    chat,
    notes,
    p2pWorkspaces,
    systemPaths,
    workspaceId,
    workspace,
    setWorkspace,
    setActiveView,
    activeAssistant,
    activeKnowledgeBase = null,
    appSettings,
    updateAppSettings,
  } = deps

  const [agentPrefillText, setAgentPrefillText] = useState<string | null>(null)
  const [agentPrefillAttachments, setAgentPrefillAttachments] = useState<
    PendingAttachment[] | null
  >(null)
  /** Hidden text injected into the next agent send (e.g. translation parse/translate body). */
  const agentHiddenContextRef = useRef<string | null>(null)
  const [chatPrefillRevision, setChatPrefillRevision] = useState(0)
  /** Consumed when entering translate view so openDocument wins over enterDocumentsSection. */
  const pendingTranslateKnowledgePathsRef = useRef<string[] | null>(null)

  const handleSelectWorkspaceFolder = useCallback(async () => {
    if (!workspaceId) return

    const defaultPath =
      getEffectiveWorkingDirectory(
        activeAssistant?.parameters.workingDirectory,
        workspace,
        systemPaths,
      ) || undefined
    const pickResult = await window.api.invoke(IpcChannel.DialogSelectFolder, { defaultPath })
    if (!pickResult.ok) {
      chat.setError(pickResult.error.message)
      return
    }

    const { path } = pickResult.data as { path: string | null }
    if (!path) return

    const updateResult = await updateWorkspaceSettings(workspaceId, { folderPath: path })
    if (!updateResult.ok) {
      chat.setError(updateResult.error)
      return
    }
    setWorkspace(updateResult.workspace)

    if (activeAssistant) {
      const assistantResult = await updateAssistantWorkingDirectory(activeAssistant, path)
      if (!assistantResult.ok) {
        chat.setError(assistantResult.error)
        return
      }
      await chat.loadAssistants()
    }
  }, [activeAssistant, workspace, workspaceId, systemPaths, chat, setWorkspace])

  const handleCodeEditorChange = useCallback(
    async (editorId: CodeEditorId) => {
      if (!workspaceId) return
      const updateResult = await updateWorkspaceSettings(workspaceId, { codeEditor: editorId })
      if (!updateResult.ok) {
        chat.setError(updateResult.error)
        return
      }
      setWorkspace(updateResult.workspace)
    },
    [workspaceId, chat, setWorkspace],
  )

  const handleP2pWorkspaceUpdated = useCallback(
    (updated: P2pWorkspace) => {
      p2pWorkspaces.updateWorkspace(updated)
    },
    [p2pWorkspaces.updateWorkspace],
  )

  const handleP2pWorkspaceLeft = useCallback(() => {
    if (p2pWorkspaces.activeId) {
      p2pWorkspaces.removeWorkspace(p2pWorkspaces.activeId)
    }
    void p2pWorkspaces.load()
    void Promise.all([chat.loadAssistants(), chat.loadSessions()])
    setActiveView('agent')
  }, [
    chat.loadAssistants,
    chat.loadSessions,
    p2pWorkspaces.activeId,
    p2pWorkspaces.load,
    p2pWorkspaces.removeWorkspace,
    setActiveView,
  ])

  const handlePrefillConsumed = useCallback(() => {
    setAgentPrefillText(null)
    setAgentPrefillAttachments(null)
  }, [])

  /** Prefill the agent composer (used by translate「去提问」and similar module handoffs). */
  const prefillAgentChat = useCallback(
    (
      text: string,
      attachments?: PendingAttachment[] | null,
      hiddenContext?: string | null,
    ) => {
      setAgentPrefillAttachments(attachments?.length ? attachments : null)
      setAgentPrefillText(text)
      agentHiddenContextRef.current = hiddenContext?.trim() ? hiddenContext : null
      setChatPrefillRevision((value) => value + 1)
    },
    [],
  )

  const consumeAgentHiddenContext = useCallback((): string | null => {
    const context = agentHiddenContextRef.current
    agentHiddenContextRef.current = null
    return context
  }, [])

  const handleEditUserMessage = useCallback(
    (messageId: string) => {
      const prefill = chat.beginEditUserMessage(messageId)
      if (!prefill) return
      setAgentPrefillText(prefill.text)
      setAgentPrefillAttachments(prefill.attachments.length > 0 ? prefill.attachments : null)
      setChatPrefillRevision((value) => value + 1)
    },
    [chat.beginEditUserMessage],
  )

  const handleChatWithNote = useCallback(
    (noteId: string) => {
      const note = notes.notes.find((item) => item.id === noteId)
      if (!note) return
      setAgentPrefillAttachments(null)
      setAgentPrefillText(buildChatWithNoteDraft(note))
      setChatPrefillRevision((value) => value + 1)
      setActiveView('agent')
      if (!chat.activeSessionId) {
        void chat.createSession(activeAssistant?.id)
      }
    },
    [activeAssistant?.id, chat, notes.notes, setActiveView],
  )

  const handleAskSelection = useCallback(
    (text: string) => {
      const trimmed = text.trim()
      if (!trimmed) return
      setAgentPrefillAttachments(null)
      setAgentPrefillText(trimmed)
      setChatPrefillRevision((value) => value + 1)
      setActiveView('agent')
      if (!chat.activeSessionId) {
        void chat.createSession(activeAssistant?.id)
      }
    },
    [activeAssistant?.id, chat, setActiveView],
  )

  useEffect(() => {
    return window.api.subscribe(UI_ASK_SELECTION_CHANNEL, (payload) => {
      const text =
        payload && typeof payload === 'object' && 'text' in payload && typeof (payload as { text?: unknown }).text === 'string'
          ? (payload as { text: string }).text
          : ''
      handleAskSelection(text)
    })
  }, [handleAskSelection])

  const handleChatWithKnowledgeFiles = useCallback(
    async (items: KnowledgeFilePanelItem[], knowledgeBase?: KnowledgeBase | null) => {
      try {
        const result = await stageKnowledgeFilesForChat(items)
        if ('error' in result) {
          chat.setError(result.error)
          return
        }

        // Use the KB passed from the knowledge page (covers default-folder virtual IDs);
        // fall back to chat-page active only when the caller did not pass one.
        const resolvedKb =
          knowledgeBase !== undefined ? knowledgeBase : activeKnowledgeBase

        // Stay on the current agent-page session when possible; never land on
        // 项目管理 / 课堂 / 自动化 module agents.
        const targetAssistant = resolveKnowledgeAskAssistant(
          chat.assistants,
          activeAssistant?.id,
        )

        setActiveView('agent')

        if (targetAssistant) {
          const activeSession = chat.activeSessionId
            ? chat.sessions.find((session) => session.id === chat.activeSessionId)
            : null
          // Same eligible agent → keep the exact current session.
          if (activeSession?.assistantId !== targetAssistant.id) {
            const latest = chat.sessions
              .filter((session) => session.assistantId === targetAssistant.id)
              .sort((left, right) => right.updatedAt - left.updatedAt)[0]
            if (latest) {
              await chat.selectSession(latest.id)
            } else {
              await chat.createSession(targetAssistant.id)
            }
          }
        } else if (!chat.activeSessionId) {
          await chat.createSession()
        }

        // Apply KB analysis model after the target agent is active so header/send both use it.
        const analysisModelId = resolveKnowledgeAnalysisModelId(resolvedKb, chat.providers)
        if (analysisModelId && targetAssistant) {
          chat.setSelectedModelIds([analysisModelId])
          if (targetAssistant.modelId !== analysisModelId) {
            const updated = await updateAssistantModel(targetAssistant, analysisModelId)
            if (!updated.ok) {
              chat.setError(updated.error)
              return
            }
            await chat.loadAssistants()
          }
        }

        // Bind the source KB and turn on knowledge search so RAG runs after 去提问.
        if (targetAssistant && resolvedKb?.id) {
          const bound = await bindAssistantKnowledgeBase(targetAssistant, resolvedKb.id)
          if (!bound.ok) {
            chat.setError(bound.error)
            return
          }
          updateAppSettings?.({
            kbEnabledByAssistantId: {
              ...(appSettings?.kbEnabledByAssistantId ?? {}),
              [targetAssistant.id]: true,
            },
          })
          if (bound.changed) {
            await chat.loadAssistants()
          }
        }

        setAgentPrefillAttachments(result.attachments)
        setAgentPrefillText(result.draftText)
        setChatPrefillRevision((value) => value + 1)
      } catch (error) {
        chat.setError(error instanceof Error ? error.message : '准备知识库附件失败')
      }
    },
    [
      activeAssistant,
      activeKnowledgeBase,
      appSettings?.kbEnabledByAssistantId,
      chat,
      setActiveView,
      updateAppSettings,
    ],
  )

  const handleTranslateWithKnowledgeFiles = useCallback(
    (items: KnowledgeFilePanelItem[], _knowledgeBase?: KnowledgeBase | null) => {
      const paths = items
        .map((item) => item.absolutePath?.trim())
        .filter((path): path is string => Boolean(path && isTranslationDocumentPath(path)))
      if (paths.length === 0) {
        chat.setError('所选文件无法带到翻译（仅支持 PDF / Word / Excel）')
        return
      }
      pendingTranslateKnowledgePathsRef.current = paths
      setActiveView('translate')
    },
    [chat, setActiveView],
  )

  const consumePendingTranslateKnowledgePaths = useCallback(() => {
    const paths = pendingTranslateKnowledgePathsRef.current
    pendingTranslateKnowledgePathsRef.current = null
    return paths
  }, [])

  const handleOpenNote = useCallback(
    (noteId: string) => {
      const exists = notes.notes.some((item) => item.id === noteId)
      if (!exists) return false
      setActiveView('notes')
      notes.selectNote(noteId)
      return true
    },
    [notes, setActiveView],
  )

  const handleOpenGroupNote = useCallback(
    async (request: OpenGroupNoteRequest) => {
      const ok = await notes.openGroupSharedNote(request)
      if (!ok) return
      setActiveView('notes')
    },
    [notes, setActiveView],
  )

  const handleSyncGroupNoteLock = useCallback(
    (noteId: string, locked: boolean) => {
      notes.syncGroupNoteLock(noteId, locked)
    },
    [notes],
  )

  const handleReloadAssistants = useCallback(async () => {
    await chat.loadAssistants()
    await chat.loadSessions()
  }, [chat])

  const handleOpenGroupAgentSession = useCallback(
    async (request: OpenGroupAgentSessionRequest) => {
      if (request.isOwner && request.localSessionId) {
        setActiveView('agent')
        await chat.selectSession(request.localSessionId)
        return
      }

      const result = await openGroupAgentSession(request)
      if (!result.ok) {
        chat.setError(result.error)
        return
      }

      await Promise.all([chat.loadAssistants(), chat.loadSessions()])
      setActiveView('agent')
      await chat.selectSession(result.sessionId)
    },
    [chat, setActiveView],
  )

  const handleOpenGroupKnowledgeMarkdown = useCallback(
    async (request: OpenGroupKnowledgeMarkdownRequest) => {
      const ok = await notes.openGroupKnowledgeMarkdown(request)
      if (!ok) return
      setActiveView('notes')
    },
    [notes, setActiveView],
  )

  const handleSaveGroupNoteAsCopy = useCallback(
    async (request: SaveGroupNoteAsCopyRequest) => {
      const noteId = await notes.saveGroupNoteAsCopy(request)
      if (!noteId) return
      setActiveView('notes')
    },
    [notes, setActiveView],
  )

  return {
    agentPrefillText,
    agentPrefillAttachments,
    chatPrefillRevision,
    handleSelectWorkspaceFolder,
    handleCodeEditorChange,
    handleP2pWorkspaceUpdated,
    handleP2pWorkspaceLeft,
    handlePrefillConsumed,
    prefillAgentChat,
    consumeAgentHiddenContext,
    handleEditUserMessage,
    handleChatWithNote,
    handleChatWithKnowledgeFiles,
    handleTranslateWithKnowledgeFiles,
    consumePendingTranslateKnowledgePaths,
    handleOpenNote,
    handleOpenGroupNote,
    handleSyncGroupNoteLock,
    handleReloadAssistants,
    handleOpenGroupAgentSession,
    handleOpenGroupKnowledgeMarkdown,
    handleSaveGroupNoteAsCopy,
  }
}
