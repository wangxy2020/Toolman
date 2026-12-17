import {
  IpcChannel,
  isAssistantLibAssistantName,
  isAssistantLibSession,
  type Session,
} from '@toolman/shared'
import { healClassroomChatOrphans } from '../assistant-lib/classroom-session-binding'
import { MiddleSidebar } from '../../components/layout/MiddleSidebar'
import { KnowledgeSidebar } from '../knowledge/KnowledgeSidebar'
import { NotesSidebar } from '../notes/NotesSidebar'
import { CommunitySidebar } from '../community/CommunitySidebar'
import { GroupSidebar } from '../group/GroupSidebar'
import { ProjectSidebar } from '../project-manager/ProjectSidebar'
import { TranslationSidebar } from '../translation/TranslationSidebar'
import { AssistantLibSidebar } from '../assistant-lib/AssistantLibSidebar'
import { syncChatSessionRenameToWorkflow } from '../workflow/automation-session-binding'
import { useWorkflows } from '../workflow/useWorkflows'
import { WorkflowSidebar } from '../workflow/WorkflowSidebar'
import {
  DEFAULT_KNOWLEDGE_FOLDER_ID,
  DEFAULT_LOCAL_FILES_FOLDER_ID,
  DEFAULT_NETWORK_KNOWLEDGE_FOLDER_ID,
  DEFAULT_SYNC_KNOWLEDGE_FOLDER_ID,
  FILE_DEDUP_TOOL_ID,
  FILE_REGISTRY_TOOL_ID,
} from '../knowledge/knowledge-sidebar-types'
import { updateAssistantName } from './chat-page-handlers'
import { useChatPageSidebars, type ChatPageSidebarsProps } from './useChatPageSidebars'

export type { ChatPageSidebarsProps }
export { useChatPageSidebars } from './useChatPageSidebars'

export function ChatPageSidebars(props: ChatPageSidebarsProps) {
  const {
    showContentSidebar,
    activeView,
    sidebarAssistants,
    chat,
    handleDeleteAssistant,
    setShowAssistants,
    knowledge,
    knowledgeSection,
    setShowKnowledgeCreate,
    notes,
    communitySidebarSection,
    p2pWorkspaces,
    registrationGate,
    setShowGroupCreate,
    setShowGroupJoin,
    setPendingJoinCancelId,
    setShowGroupJoinPending,
    projectSidebarTab,
    setProjectSidebarTab,
    translationSection,
    setTranslationSection,
    translation,
  } = props

  const {
    assistantLibSessions,
    assistantLibWorkspaceId,
    handleSelectKnowledge,
    handleSelectKnowledgeSection,
    handleSelectCommunitySection,
    handleSelectDocument,
    handleCreateFolder,
    handleDeleteFolder,
    handleDeleteDocument,
    handleAddDocumentToKnowledge,
    handleOpenDocument,
  } = useChatPageSidebars(props)
  const { items: workflowItems, rename: renameWorkflow } = useWorkflows()

  if (!showContentSidebar) return null

  if (activeView === 'agent') {
    return (
      <MiddleSidebar
        assistants={sidebarAssistants}
        sessions={chat.sessions}
        activeSessionId={chat.activeSessionId}
        sessionsLoading={chat.sessionsLoading}
        onSelectSession={chat.selectSession}
        onSelectAssistant={(assistantId) => {
          void (async () => {
            const assistant = sidebarAssistants.find((item) => item.id === assistantId)
            if (!assistant) return
            const isClassroom = isAssistantLibAssistantName(assistant.name)
            let sessionsSnapshot = chat.sessions
            if (isClassroom) {
              const items = await chat.loadSessions()
              sessionsSnapshot = items.length > 0 ? items : chat.sessions
              const healed = await healClassroomChatOrphans({
                classroomAssistantId: assistant.id,
                sessions: sessionsSnapshot,
                updateSession: async (sessionId, patch) => {
                  const result = await window.api.invoke(IpcChannel.SessionUpdate, {
                    id: sessionId,
                    title: patch.title,
                    metadata: patch.metadata,
                  })
                  if (!result.ok) return null
                  const session = result.data as Session
                  chat.upsertSession(session)
                  return session
                },
                deleteSession: async (sessionId) => {
                  const result = await window.api.invoke(IpcChannel.SessionDelete, {
                    id: sessionId,
                  })
                  if (!result.ok) return false
                  await chat.loadSessions()
                  return true
                },
              })
              if (healed.healed) {
                const refreshed = await chat.loadSessions()
                sessionsSnapshot = refreshed.length > 0 ? refreshed : chat.sessions
                if (healed.keepSessionId) {
                  await chat.selectSession(healed.keepSessionId)
                  return
                }
              }
            }
            const topics = (
              isClassroom
                ? sessionsSnapshot.filter(
                    (session) =>
                      session.assistantId === assistantId ||
                      isAssistantLibSession(session.metadata),
                  )
                : sessionsSnapshot.filter((session) => session.assistantId === assistantId)
            ).sort((left, right) => right.updatedAt - left.updatedAt)
            if (
              chat.activeSessionId &&
              topics.some((session) => session.id === chat.activeSessionId)
            ) {
              return
            }
            const latest = topics[0]
            if (latest) {
              await chat.selectSession(latest.id)
              return
            }
            if (!isClassroom) {
              await chat.createSession(assistantId)
            }
          })()
        }}
        onCreateSession={(assistantId) => void chat.createSession(assistantId)}
        onRenameSession={(id, title) => {
          void (async () => {
            const previousTitle = chat.sessions.find((session) => session.id === id)?.title ?? ''
            const updated = await chat.renameSession(id, title)
            if (!updated) return
            await syncChatSessionRenameToWorkflow({
              sessionId: id,
              previousTitle,
              nextTitle: title,
              items: workflowItems,
              renameWorkflow,
            })
          })()
        }}
        onDeleteSession={(id) => void chat.deleteSession(id)}
        onRenameAssistant={(id, name) => {
          void (async () => {
            const result = await updateAssistantName(id, name)
            if (!result.ok) {
              chat.setError(result.error)
              return
            }
            await chat.loadAssistants()
          })()
        }}
        onDeleteAssistant={(id) => void handleDeleteAssistant(id)}
        onAddAssistant={() => setShowAssistants(true)}
      />
    )
  }

  if (activeView === 'knowledge') {
    return (
      <KnowledgeSidebar
        items={knowledge.items}
        activeId={knowledge.activeId}
        activeSection={knowledgeSection}
        loading={knowledge.loading}
        onSelect={handleSelectKnowledge}
        onSelectDefaultFolder={() => {
          knowledge.setActiveId(DEFAULT_KNOWLEDGE_FOLDER_ID)
          props.setKnowledgeSection('local')
        }}
        onSelectDefaultSyncFolder={() => {
          knowledge.setActiveId(DEFAULT_SYNC_KNOWLEDGE_FOLDER_ID)
          props.setKnowledgeSection('sync')
        }}
        onSelectDefaultNetworkFolder={() => {
          knowledge.setActiveId(DEFAULT_NETWORK_KNOWLEDGE_FOLDER_ID)
          props.setKnowledgeSection('network')
        }}
        onSelectDefaultLocalFilesFolder={() => {
          knowledge.setActiveId(DEFAULT_LOCAL_FILES_FOLDER_ID)
          props.setKnowledgeSection('local-files')
        }}
        onSelectFileRegistry={() => {
          knowledge.setActiveId(FILE_REGISTRY_TOOL_ID)
          props.setKnowledgeSection('file-tools')
        }}
        onSelectFileDedup={() => {
          knowledge.setActiveId(FILE_DEDUP_TOOL_ID)
          props.setKnowledgeSection('file-tools')
        }}
        onSelectSection={handleSelectKnowledgeSection}
        onCreate={() => setShowKnowledgeCreate(true)}
        onDelete={(id) => void knowledge.remove(id)}
        onRenamed={() => void knowledge.load()}
      />
    )
  }

  if (activeView === 'notes') {
    return (
      <NotesSidebar
        notebooks={notes.notebooks}
        notesByNotebook={notes.notesByNotebook}
        activeNoteId={notes.activeNoteId}
        expandedNotebookIds={notes.expandedNotebookIds}
        searchQuery={notes.searchQuery}
        activeTagFilter={notes.activeTagFilter}
        onSearchQueryChange={notes.setSearchQuery}
        onTagFilterChange={notes.setActiveTagFilter}
        onToggleExpanded={notes.toggleExpanded}
        onCreateNotebook={notes.createNotebook}
        onCreateNote={notes.createNote}
        onSelectNote={notes.selectNote}
        onRenameNotebook={notes.renameNotebook}
        onRenameNote={notes.renameNote}
        onDeleteNotebook={notes.deleteNotebook}
        onDeleteNote={notes.deleteNote}
        onMoveNote={notes.moveNote}
        onIngestNotebook={(notebookId, notebookName) =>
          props.setNotesIngestTarget({ notebookId, notebookName })
        }
        onIngestNote={(noteId, noteTitle) =>
          props.setNotesIngestTarget({ noteIds: [noteId], noteTitle })
        }
      />
    )
  }

  if (activeView === 'community') {
    return (
      <CommunitySidebar
        activeSection={communitySidebarSection}
        onSelectSection={handleSelectCommunitySection}
      />
    )
  }

  if (activeView === 'translate') {
    return (
      <TranslationSidebar
        activeSection={translationSection}
        onSelectSection={setTranslationSection}
        folders={translation.folders}
        documents={translation.documents}
        activeDocumentId={translation.activeDocumentId}
        renameDocumentId={translation.renameDocumentId}
        onSelectDocument={handleSelectDocument}
        onStartRenameDocument={translation.startRenameDocument}
        onRenameDocument={translation.renameDocument}
        onCancelRenameDocument={translation.cancelRenameDocument}
        onDeleteDocument={handleDeleteDocument}
        onMoveDocument={translation.moveDocument}
        onAddDocumentToKnowledge={handleAddDocumentToKnowledge}
        onCreateFolder={handleCreateFolder}
        onRenameFolder={translation.renameFolder}
        onDeleteFolder={handleDeleteFolder}
        onOpenDocument={handleOpenDocument}
      />
    )
  }

  if (activeView === 'workflow') {
    return (
      <WorkflowSidebar
        assistants={chat.assistants}
        sessions={chat.sessions}
        activeSession={chat.activeSession}
        createSession={chat.createSession}
        selectSession={chat.selectSession}
        renameSession={(id, title) => chat.renameSession(id, title)}
        deleteSession={(id) => chat.deleteSession(id)}
      />
    )
  }

  if (activeView === 'projects') {
    return (
      <ProjectSidebar
        activeTab={projectSidebarTab}
        onSelectTab={setProjectSidebarTab}
      />
    )
  }

  if (activeView === 'assistant-lib') {
    return (
      <AssistantLibSidebar
        workspaceId={assistantLibWorkspaceId}
        sessions={assistantLibSessions}
        activeSessionId={chat.activeSessionId}
        onSelectSession={(id) => void chat.selectSession(id)}
      />
    )
  }

  if (activeView === 'group') {
    return (
      <GroupSidebar
        myGroups={p2pWorkspaces.myGroups}
        joinedGroups={p2pWorkspaces.joinedGroups}
        pendingJoinCount={p2pWorkspaces.pendingJoinIds.length}
        activeId={p2pWorkspaces.activeId}
        loading={p2pWorkspaces.loading}
        onSelect={p2pWorkspaces.setActiveId}
        onCreate={() => {
          if (!registrationGate.requireRegistration('group')) return
          setShowGroupCreate(true)
        }}
        onJoin={() => {
          if (!registrationGate.requireRegistration('group')) return
          setShowGroupJoin(true)
        }}
        onShowPendingJoins={() => {
          setPendingJoinCancelId(p2pWorkspaces.pendingJoinIds[0] ?? null)
          setShowGroupJoinPending(true)
        }}
      />
    )
  }

  return null
}
