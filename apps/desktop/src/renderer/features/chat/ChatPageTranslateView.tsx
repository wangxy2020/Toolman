import {
  isLegacyPerCourseTeachingAssistant,
  type Assistant,
  type Session,
} from '@toolman/shared'
import { useCallback, useMemo } from 'react'
import { isGroupSharedMirrorAssistant } from '../group/group-agent-utils'
import { TranslationPage } from '../translation/TranslationPage'
import type { AppView } from '../../types/app-view'
import type { PendingAttachment } from './chat-attachments'
import type { ChatPageState } from './useChatPage'

type ChatPageTranslateViewProps = Pick<
  ChatPageState,
  | 'workspaceId'
  | 'translationSection'
  | 'translationWorkspaceKey'
  | 'translationLanguages'
  | 'translation'
> & {
  providers: ChatPageState['chat']['providers']
  assistants: Assistant[]
  sessions: Session[]
  activeSessionId: string | null
  notes: ChatPageState['notes']
  setActiveView: (view: AppView) => void
  selectSession: (sessionId: string) => void | Promise<void>
  createSession: (assistantId?: string) => Promise<Session | null>
  prefillAgentChat: (
    text: string,
    attachments?: PendingAttachment[] | null,
    hiddenContext?: string | null,
  ) => void
}

export function ChatPageTranslateView({
  workspaceId,
  translationSection,
  translationWorkspaceKey,
  providers,
  assistants,
  sessions,
  activeSessionId,
  translationLanguages,
  translation,
  notes,
  setActiveView,
  selectSession,
  createSession,
  prefillAgentChat,
}: ChatPageTranslateViewProps) {
  const askAssistants = useMemo(
    () =>
      assistants
        .filter(
          (assistant) =>
            !isGroupSharedMirrorAssistant(assistant) &&
            !isLegacyPerCourseTeachingAssistant(assistant),
        )
        .map((assistant) => ({ id: assistant.id, name: assistant.name })),
    [assistants],
  )

  const handleAskAgent = useCallback(
    (assistantId: string | null, draftText: string, hiddenContext?: string | null) => {
      const targetId =
        (assistantId && askAssistants.some((item) => item.id === assistantId)
          ? assistantId
          : null) ??
        askAssistants[0]?.id ??
        null

      // Jump immediately; session/prefill after so navigation never blocks.
      setActiveView('agent')

      void (async () => {
        if (targetId) {
          const active = activeSessionId
            ? sessions.find((session) => session.id === activeSessionId)
            : null
          if (active?.assistantId !== targetId) {
            const latest = sessions
              .filter((session) => session.assistantId === targetId)
              .sort((left, right) => right.updatedAt - left.updatedAt)[0]
            if (latest) {
              await selectSession(latest.id)
            } else {
              await createSession(targetId)
            }
          }
        }

        // Filename-only draft in the input; parse/translate rides as hidden send context.
        prefillAgentChat(draftText, null, hiddenContext)
      })()
    },
    [
      activeSessionId,
      askAssistants,
      createSession,
      prefillAgentChat,
      selectSession,
      sessions,
      setActiveView,
    ],
  )

  return (
    <TranslationPage
      key={`${translationWorkspaceKey}-${translationSection}`}
      workspaceId={workspaceId}
      section={translationSection}
      folders={translation.folders}
      providers={providers}
      assistants={askAssistants}
      translationLanguages={translationLanguages}
      activeContrast={translation.activeContrast}
      activeDocument={translation.activeDocument}
      onSaveContrast={translation.saveContrast}
      onSaveDocument={translation.saveDocument}
      onSaveDocumentToNotes={(title, content) => {
        notes.createNoteFromMessage(title, content)
        setActiveView('notes')
      }}
      onOpenDocumentPath={translation.openDocument}
      onUpdateDocumentSourceText={translation.updateDocumentSourceText}
      onUpdateDocumentPageSnapshots={translation.updateDocumentPageSnapshots}
      onUpdateDocumentPageRemark={translation.updateDocumentPageRemark}
      onClearActiveDocument={translation.clearActiveDocument}
      onResetDocumentContent={translation.resetDocumentContent}
      onAskAgent={handleAskAgent}
    />
  )
}
