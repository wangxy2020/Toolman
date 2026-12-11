import type { Assistant, Provider, Workspace } from '@toolman/shared'
import { IconSliders } from '../../components/icons'
import { HeaderIconButton } from '../../components/layout/HeaderIconButton'
import { AssistantNameSelector } from './AssistantNameSelector'
import { MultiModelSelector } from './MultiModelSelector'
import { TaskStatusMenu } from './TaskStatusMenu'
import { WorkspaceFolderSelector } from './WorkspaceFolderSelector'
import type { CodeEditorId } from './code-editor-options'
import { useI18n } from '../../i18n/useI18n'

interface Props {
  assistant: Assistant | null
  workspace: Workspace | null
  providers: Provider[]
  selectedModelIds: string[]
  onModelChange: (modelIds: string[]) => void
  onSelectWorkspaceFolder: () => void
  /** Kept for API compatibility; code editor entry is temporarily hidden. */
  onCodeEditorChange?: (editorId: CodeEditorId) => void
  onOpenMessageSettings: () => void
  onOpenAgentSettings: () => void
  messageSettingsOpen?: boolean
  hasConfiguredProvider: boolean
  onOpenSettings: () => void
  groupProxyMode?: boolean
  sessionId?: string | null
}

export function ChatHeader({
  assistant,
  workspace,
  providers,
  selectedModelIds,
  onModelChange,
  onSelectWorkspaceFolder,
  onOpenMessageSettings,
  onOpenAgentSettings,
  messageSettingsOpen = false,
  hasConfiguredProvider,
  onOpenSettings,
  groupProxyMode = false,
  sessionId = null,
}: Props) {
  const { t } = useI18n()
  return (
    <header className="tm-chat-header">
      <div className="tm-chat-breadcrumb">
        <AssistantNameSelector assistant={assistant} onOpenSettings={onOpenAgentSettings} />
        <span className="tm-chat-breadcrumb-sep">/</span>
        <MultiModelSelector
          providers={providers}
          selectedModelIds={selectedModelIds}
          onChange={onModelChange}
          readOnly={groupProxyMode}
        />
        <span className="tm-chat-breadcrumb-sep">/</span>
        <WorkspaceFolderSelector
          workspace={workspace}
          workingDirectory={assistant?.parameters.workingDirectory}
          onSelectFolder={onSelectWorkspaceFolder}
          readOnly={groupProxyMode}
        />
      </div>

      <div className="tm-chat-header-end">
        {!hasConfiguredProvider && (
          <button type="button" className="tm-model-pill tm-model-pill--warn" onClick={onOpenSettings}>
            {t('chat.configureApiKey')}
          </button>
        )}

        <TaskStatusMenu workspaceId={workspace?.id} sessionId={sessionId} />
        <HeaderIconButton
          label={t('chat.messageSettings')}
          active={messageSettingsOpen}
          onClick={onOpenMessageSettings}
        >
          <IconSliders size={16} />
        </HeaderIconButton>
      </div>
    </header>
  )
}
