import type { KnowledgePageProps } from './knowledge-page-types'
import type { UseKnowledgePageStateResult } from './useKnowledgePageState'
import { useKnowledgePageDocumentsList } from './useKnowledgePageDocumentsList'
import { useKnowledgePageDocumentsMutate } from './useKnowledgePageDocumentsMutate'
import { useKnowledgePageDocumentsSelection } from './useKnowledgePageDocumentsSelection'

export function useKnowledgePageDocuments(
  props: KnowledgePageProps,
  state: UseKnowledgePageStateResult,
) {
  const list = useKnowledgePageDocumentsList(props, state)
  const selection = useKnowledgePageDocumentsSelection(props, state, list)
  const mutate = useKnowledgePageDocumentsMutate(props, state, list, selection)

  return {
    documents: list.documents,
    selectedIds: selection.selectedIds,
    contextMenu: selection.contextMenu,
    setContextMenu: selection.setContextMenu,
    panelDocuments: list.panelDocuments,
    chatAttachableFiles: selection.chatAttachableFiles,
    translateOpenableFiles: selection.translateOpenableFiles,
    panelLoading: list.panelLoading,
    statusFallback: list.statusFallback,
    statusPriority: list.statusPriority,
    statusMeta: list.statusMeta,
    moveTargets: list.moveTargets,
    defaultMoveTargets: list.defaultMoveTargets,
    syncMoveTargets: list.syncMoveTargets,
    showDefaultSyncTarget: list.showDefaultSyncTarget,
    handleChatWithFiles: selection.handleChatWithFiles,
    handleTranslateWithFiles: selection.handleTranslateWithFiles,
    handleToggleSelect: selection.handleToggleSelect,
    handleSelectAll: selection.handleSelectAll,
    handleClearSelection: selection.handleClearSelection,
    handleSortFieldChange: selection.handleSortFieldChange,
    handleDeleteDocument: mutate.handleDeleteDocument,
    handleDeleteSelected: mutate.handleDeleteSelected,
    handleImportFiles: mutate.handleImportFiles,
    handleAddUrl: mutate.handleAddUrl,
    handleAddSitemap: mutate.handleAddSitemap,
    handleReindexAll: mutate.handleReindexAll,
    handleReindexSelected: mutate.handleReindexSelected,
    handleMoveTo: mutate.handleMoveTo,
    handleMoveToSync: mutate.handleMoveToSync,
    handleContextMenu: selection.handleContextMenu,
    confirmDeleteDocuments: mutate.confirmDeleteDocuments,
    confirmReindexDocuments: mutate.confirmReindexDocuments,
    onChatWithKnowledgeFiles: props.onChatWithKnowledgeFiles,
  }
}
