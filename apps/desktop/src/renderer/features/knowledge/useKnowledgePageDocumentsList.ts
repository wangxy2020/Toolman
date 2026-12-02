import { useMemo } from 'react'
import { knowledgeDocumentToPanelItem } from './KnowledgeBaseFilePanel'
import { formatKnowledgeIngestStatusBarMessage } from './knowledge-file-display'
import { sortKnowledgeFilePanelItems } from './knowledge-file-sort'
import {
  listKnowledgeMoveKbTargets,
  type KnowledgeMoveDefaultKind,
} from './knowledge-move-documents'
import { knowledgeKindForSection } from './knowledge-sidebar-types'
import { useKnowledgeDocuments } from './useKnowledgeDocuments'
import type { KnowledgePageProps } from './knowledge-page-types'
import type { UseKnowledgePageStateResult } from './useKnowledgePageState'

export function useKnowledgePageDocumentsList(
  {
    workspaceId,
    section,
    knowledgeItems,
  }: Pick<KnowledgePageProps, 'workspaceId' | 'section' | 'knowledgeItems'>,
  state: Pick<
    UseKnowledgePageStateResult,
    | 't'
    | 'sortField'
    | 'sortAscending'
    | 'dedupScanState'
    | 'isFileDedupView'
    | 'showingDefaultFolder'
    | 'showingDefaultSyncFolder'
    | 'showingDefaultLocalFilesFolder'
    | 'localDefaultKb'
    | 'syncDefaultKb'
    | 'localFilesDefaultKb'
    | 'importTarget'
    | 'defaultFolderInitializing'
  >,
) {
  const {
    t,
    sortField,
    sortAscending,
    dedupScanState,
    isFileDedupView,
    showingDefaultFolder,
    showingDefaultSyncFolder,
    showingDefaultLocalFilesFolder,
    localDefaultKb,
    syncDefaultKb,
    localFilesDefaultKb,
    importTarget,
    defaultFolderInitializing,
  } = state

  const documents = useKnowledgeDocuments(workspaceId, importTarget.kbId)
  const sameLevelKind = knowledgeKindForSection(section)

  const moveTargets = useMemo(() => {
    if (!sameLevelKind) return []
    return listKnowledgeMoveKbTargets({
      items: knowledgeItems ?? [],
      excludeKbId: importTarget.kbId,
      kinds: [sameLevelKind],
    })
  }, [knowledgeItems, importTarget.kbId, sameLevelKind])

  const defaultMoveTargets = useMemo(() => {
    const entries: Array<{ kind: KnowledgeMoveDefaultKind; label: string }> = []
    if (sameLevelKind === 'local' && !showingDefaultFolder) {
      if (localDefaultKb.kbId == null || localDefaultKb.kbId !== importTarget.kbId) {
        entries.push({
          kind: 'local',
          label: t('knowledgePage.contextMenu.moveToDefault'),
        })
      }
    } else if (sameLevelKind === 'sync' && !showingDefaultSyncFolder) {
      if (syncDefaultKb.kbId == null || syncDefaultKb.kbId !== importTarget.kbId) {
        entries.push({
          kind: 'sync',
          label: t('knowledgePage.contextMenu.moveToDefault'),
        })
      }
    } else if (sameLevelKind === 'local_files' && !showingDefaultLocalFilesFolder) {
      if (
        localFilesDefaultKb.kbId == null ||
        localFilesDefaultKb.kbId !== importTarget.kbId
      ) {
        entries.push({
          kind: 'local_files',
          label: t('knowledgePage.contextMenu.moveToDefault'),
        })
      }
    }
    return entries
  }, [
    importTarget.kbId,
    localDefaultKb.kbId,
    localFilesDefaultKb.kbId,
    sameLevelKind,
    showingDefaultFolder,
    showingDefaultLocalFilesFolder,
    showingDefaultSyncFolder,
    syncDefaultKb.kbId,
    t,
  ])

  /** @deprecated Prefer moveTargets */
  const syncMoveTargets = moveTargets.filter((item) => item.kind === 'sync')
  const showDefaultSyncTarget = defaultMoveTargets.some((entry) => entry.kind === 'sync')

  const panelDocuments = useMemo(() => {
    const items = documents.items.map((doc) => ({
      ...knowledgeDocumentToPanelItem(doc),
      ingestProgress: documents.ingestProgressById[doc.id] ?? null,
      ingestDetail: documents.ingestDetailById[doc.id] ?? null,
    }))
    return sortKnowledgeFilePanelItems(items, sortField, sortAscending)
  }, [
    documents.ingestDetailById,
    documents.ingestProgressById,
    documents.items,
    sortField,
    sortAscending,
  ])

  const panelLoading =
    defaultFolderInitializing || (documents.loading && Boolean(importTarget.kbId))

  const statusBar = useMemo(() => {
    if (documents.ingesting) {
      const formatted = formatKnowledgeIngestStatusBarMessage({
        items: documents.items,
        progressById: documents.ingestProgressById,
        detailById: documents.ingestDetailById,
        t,
      })
      return {
        priority: {
          tone: 'info' as const,
          text: formatted?.text ?? t('knowledgePage.importing'),
        },
        fallback: {
          tone: 'info' as const,
          text: formatted?.text ?? t('knowledgePage.importing'),
        },
        meta: formatted?.meta ?? null,
      }
    }
    if (panelLoading) {
      return {
        priority: null,
        fallback: { tone: 'info' as const, text: t('common.loading') },
        meta: null,
      }
    }
    if (isFileDedupView && dedupScanState.scanning) {
      const progress = dedupScanState.progress
      const text =
        progress && progress.total > 0
          ? `${t('knowledgePage.scanningDuplicates')} ${progress.scanned}/${progress.total}`
          : t('knowledgePage.scanningDuplicates')
      return {
        priority: null,
        fallback: { tone: 'info' as const, text },
        meta: null,
      }
    }
    return {
      priority: null,
      fallback: { tone: 'muted' as const, text: t('knowledgePage.ready') },
      meta: null,
    }
  }, [
    dedupScanState.progress,
    dedupScanState.scanning,
    documents.ingestDetailById,
    documents.ingestProgressById,
    documents.ingesting,
    documents.items,
    isFileDedupView,
    panelLoading,
    t,
  ])

  return {
    documents,
    panelDocuments,
    panelLoading,
    statusFallback: statusBar.fallback,
    statusPriority: statusBar.priority,
    statusMeta: statusBar.meta,
    moveTargets,
    defaultMoveTargets,
    syncMoveTargets,
    showDefaultSyncTarget,
  }
}
