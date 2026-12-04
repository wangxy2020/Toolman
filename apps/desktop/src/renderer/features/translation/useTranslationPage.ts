import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  type Provider,
  type TranslationLanguage,
} from '@toolman/shared'
import { useI18n } from '../../i18n/useI18n'
import { isModelIdAvailable } from '../chat/model-utils'
import { normalizeTranslationLanguages } from '../chat/translation-utils'
import { resolveTranslationModelId } from './resolve-translation-model-id'
import type { TranslationContrastViewHandle } from './TranslationContrastView'
import type { TranslationDocumentWorkspaceHandle } from './TranslationDocumentWorkspace'
import { hasDocumentExportContent } from './translation-export'
import { buildTranslationPageStatusFallback } from './translation-page-status'
import type {
  SaveTranslationContrastInput,
  SaveTranslationDocumentInput,
} from './useTranslationRecords'
import {
  aggregateSnapshotSourceText,
  aggregateSnapshotTargetText,
} from './document-page-snapshots'
import type {
  TranslationContrastItem,
  TranslationDocumentItem,
  TranslationDocumentPageSnapshot,
  TranslationFolderItem,
} from './translation-storage'
import {
  isTranslationDocumentsSection,
  type TranslationSidebarSection,
} from './translation-sidebar-types'
import {
  buildChatWithTranslationDraft,
  buildTranslationAgentHiddenContext,
} from './translation-ask-agent-draft'
import { useTranslationSettings } from './useTranslationSettings'
import { useTranslationPageActions } from './useTranslationPageActions'
import { useTranslationPageRecordSync } from './useTranslationPageRecordSync'

export type TranslationAskAssistantOption = {
  id: string
  name: string
}

export interface TranslationPageProps {
  workspaceId: string | null
  section: TranslationSidebarSection
  folders?: TranslationFolderItem[]
  providers: Provider[]
  /** Agents shown in settings「智能体」and used by「去提问」. */
  assistants?: TranslationAskAssistantOption[]
  translationLanguages?: [TranslationLanguage, TranslationLanguage]
  activeContrast: TranslationContrastItem | null
  activeDocument: TranslationDocumentItem | null
  onSaveContrast: (input: SaveTranslationContrastInput) => string | null
  onSaveDocument: (input: SaveTranslationDocumentInput) => string | null
  onSaveDocumentToNotes?: (title: string, content: string) => void
  onOpenDocumentPath: (filePath: string, folderId?: string) => void
  onUpdateDocumentSourceText: (documentId: string, sourceText: string) => void
  onUpdateDocumentPageSnapshots?: (
    documentId: string,
    pageSnapshots: TranslationDocumentPageSnapshot[],
    extras?: { sourceText?: string; targetText?: string },
  ) => void
  onUpdateDocumentPageRemark?: (documentId: string, pageNumber: number, text: string) => void
  onClearActiveDocument: () => void
  onResetDocumentContent?: (documentId: string) => void
  /**
   * Jump to the agent module with a short composer draft.
   * `hiddenContext` is injected on send so the model sees parse/translate without filling the input.
   */
  onAskAgent?: (
    assistantId: string | null,
    draftText: string,
    hiddenContext?: string | null,
  ) => void
}

export function useTranslationPage({
  workspaceId,
  section,
  folders = [],
  providers,
  assistants = [],
  translationLanguages,
  activeContrast,
  activeDocument,
  onSaveContrast,
  onSaveDocument,
  onSaveDocumentToNotes,
  onOpenDocumentPath,
  onUpdateDocumentSourceText,
  onUpdateDocumentPageSnapshots,
  onUpdateDocumentPageRemark,
  onClearActiveDocument,
  onResetDocumentContent,
  onAskAgent,
}: TranslationPageProps) {
  const { t } = useI18n()
  const { settings, updateSettings } = useTranslationSettings()
  const [settingsOpen, setSettingsOpen] = useState(false)
  const isDocuments = isTranslationDocumentsSection(section)

  const [languages, setLanguages] = useState<[TranslationLanguage, TranslationLanguage]>(() =>
    normalizeTranslationLanguages(
      (isDocuments ? activeDocument?.languages : activeContrast?.languages) ??
        settings.languages ??
        translationLanguages,
    ),
  )
  const [sourceText, setSourceText] = useState(
    isDocuments ? (activeDocument?.sourceText ?? '') : (activeContrast?.sourceText ?? ''),
  )
  const [targetText, setTargetText] = useState(
    isDocuments ? (activeDocument?.targetText ?? '') : (activeContrast?.targetText ?? ''),
  )
  const [error, setError] = useState<string | null>(null)
  const [saveHint, setSaveHint] = useState<string | null>(null)
  const [documentBusy, setDocumentBusy] = useState(false)
  const [documentParsing, setDocumentParsing] = useState(false)
  const [documentParseProgress, setDocumentParseProgress] = useState<{
    completed: number
    total: number
    percent: number
  } | null>(null)
  const [documentTranslateProgress, setDocumentTranslateProgress] = useState<{
    completed: number
    total: number
    percent: number
  } | null>(null)
  const [documentError, setDocumentError] = useState<string | null>(null)
  const [documentTotalPages, setDocumentTotalPages] = useState(0)
  const [documentCurrentPage, setDocumentCurrentPage] = useState(1)
  const [remarkOpenPage, setRemarkOpenPage] = useState<number | null>(null)
  const remarkTimerRef = useRef<number | null>(null)
  const pendingRemarkRef = useRef<{ documentId: string; pageNumber: number; text: string } | null>(
    null,
  )
  const contrastViewRef = useRef<TranslationContrastViewHandle | null>(null)
  const documentWorkspaceRef = useRef<TranslationDocumentWorkspaceHandle | null>(null)
  const livePageSnapshotsRef = useRef<TranslationDocumentPageSnapshot[]>([])
  const showStatus = useCallback((message: string) => {
    setSaveHint(message)
    window.setTimeout(() => setSaveHint(null), 2000)
  }, [])
  const registerDocumentActions = useCallback(
    (actions: TranslationDocumentWorkspaceHandle | null) => {
      documentWorkspaceRef.current = actions
    },
    [],
  )
  const snapshotsPersistTimerRef = useRef<number | null>(null)
  const handlePageSnapshotsChange = useCallback(
    (snapshots: TranslationDocumentPageSnapshot[]) => {
      livePageSnapshotsRef.current = snapshots
      if (!activeDocument?.id || !onUpdateDocumentPageSnapshots || snapshots.length === 0) return
      // Debounce persist so parse/translate ticks do not rewrite storage every page.
      if (snapshotsPersistTimerRef.current != null) {
        window.clearTimeout(snapshotsPersistTimerRef.current)
      }
      const documentId = activeDocument.id
      const fallbackSource = activeDocument.sourceText || ''
      const fallbackTarget = activeDocument.targetText || ''
      snapshotsPersistTimerRef.current = window.setTimeout(() => {
        snapshotsPersistTimerRef.current = null
        const sourceText =
          aggregateSnapshotSourceText(snapshots).trim() || fallbackSource
        const targetText =
          aggregateSnapshotTargetText(snapshots).trim() || fallbackTarget
        onUpdateDocumentPageSnapshots(documentId, snapshots, { sourceText, targetText })
      }, 400)
    },
    [
      activeDocument?.id,
      activeDocument?.sourceText,
      activeDocument?.targetText,
      onUpdateDocumentPageSnapshots,
    ],
  )

  const cancelSnapshotsPersist = useCallback(() => {
    if (snapshotsPersistTimerRef.current != null) {
      window.clearTimeout(snapshotsPersistTimerRef.current)
      snapshotsPersistTimerRef.current = null
    }
    livePageSnapshotsRef.current = []
  }, [])

  useEffect(() => {
    return () => {
      if (snapshotsPersistTimerRef.current != null) {
        window.clearTimeout(snapshotsPersistTimerRef.current)
      }
    }
  }, [])
  const handlePageMetaChange = useCallback((meta: { totalPages: number; currentPage: number }) => {
    setDocumentTotalPages(meta.totalPages)
    setDocumentCurrentPage(meta.currentPage)
  }, [])

  useEffect(() => {
    setRemarkOpenPage(null)
  }, [activeDocument?.id])

  useEffect(() => {
    setRemarkOpenPage((openPage) =>
      openPage == null || openPage === documentCurrentPage ? openPage : null,
    )
  }, [documentCurrentPage])

  const canAddRemark = isDocuments && Boolean(activeDocument)
  const flushPageRemark = useCallback(() => {
    if (remarkTimerRef.current !== null) {
      window.clearTimeout(remarkTimerRef.current)
      remarkTimerRef.current = null
    }
    const pending = pendingRemarkRef.current
    pendingRemarkRef.current = null
    if (!pending || !onUpdateDocumentPageRemark) return
    onUpdateDocumentPageRemark(pending.documentId, pending.pageNumber, pending.text)
  }, [onUpdateDocumentPageRemark])
  const getPendingPageRemark = useCallback(
    () => pendingRemarkRef.current,
    [],
  )
  const handleToggleRemark = useCallback(() => {
    if (!canAddRemark) return
    setRemarkOpenPage((openPage) => (openPage === documentCurrentPage ? null : documentCurrentPage))
  }, [canAddRemark, documentCurrentPage])
  const handlePageRemarkChange = useCallback(
    (pageNumber: number, text: string) => {
      if (!activeDocument || !onUpdateDocumentPageRemark) return
      pendingRemarkRef.current = { documentId: activeDocument.id, pageNumber, text }
      if (remarkTimerRef.current !== null) window.clearTimeout(remarkTimerRef.current)
      remarkTimerRef.current = window.setTimeout(() => {
        remarkTimerRef.current = null
        flushPageRemark()
      }, 400)
    },
    [activeDocument, flushPageRemark, onUpdateDocumentPageRemark],
  )

  useEffect(() => {
    if (remarkOpenPage == null) flushPageRemark()
  }, [flushPageRemark, remarkOpenPage])

  useEffect(() => () => flushPageRemark(), [flushPageRemark])

  useTranslationPageRecordSync({
    isDocuments,
    activeDocumentId: activeDocument?.id ?? null,
    activeDocumentLanguages: activeDocument?.languages,
    activeDocumentSource: activeDocument?.sourceText ?? '',
    activeDocumentTarget: activeDocument?.targetText ?? '',
    activeContrastId: activeContrast?.id ?? null,
    activeContrastLanguages: activeContrast?.languages,
    activeContrastSource: activeContrast?.sourceText ?? '',
    activeContrastTarget: activeContrast?.targetText ?? '',
    settingsLanguages: settings.languages,
    translationLanguages,
    pageSnapshots: activeDocument?.pageSnapshots,
    sourceText,
    onUpdateDocumentSourceText,
    setLanguages,
    setSourceText,
    setTargetText,
    setDocumentBusy,
    setDocumentParsing,
    setDocumentError,
    setDocumentTotalPages,
    setDocumentCurrentPage,
    showStatus,
    t,
  })

  const sectionLabel =
    folders.find((folder) => folder.id === section)?.name ??
    (section === 'contrast'
      ? t('translationPage.sections.contrast')
      : t('translationPage.sections.documents'))

  const modelId = useMemo(
    () =>
      resolveTranslationModelId({
        settingsModelId: settings.modelId,
        providers,
      }),
    [providers, settings.modelId],
  )

  useEffect(() => {
    if (providers.length === 0 || !modelId) return
    if (settings.modelId === modelId) return
    if (settings.modelId && isModelIdAvailable(settings.modelId, providers)) return
    updateSettings({ ...settings, modelId })
  }, [modelId, providers, settings, updateSettings])

  const canTranslate = isDocuments
    ? Boolean(modelId && activeDocument)
    : Boolean(modelId)
  const canParse = isDocuments ? Boolean(activeDocument) : false
  const canSave = isDocuments
    ? Boolean(workspaceId && activeDocument && (sourceText.trim() || targetText.trim()))
    : Boolean(workspaceId && (sourceText.trim() || targetText.trim()))
  const canSaveToNotes = isDocuments
    ? Boolean(
        activeDocument &&
          hasDocumentExportContent({
            ...activeDocument,
            sourceText,
            targetText,
          }),
      )
    : false

  const {
    translating,
    handleSwapLanguages,
    handleClear,
    handleSave,
    handleSaveToNotes,
    handleOpenDocument,
    handleOpenExternally,
    handleParse,
    handleTranslate,
    handleSaveSettings,
  } = useTranslationPageActions({
    t,
    isDocuments,
    workspaceId,
    languages,
    setLanguages,
    sourceText,
    setSourceText,
    targetText,
    setTargetText,
    setError,
    setSaveHint,
    setDocumentBusy,
    setDocumentParsing,
    setDocumentError,
    documentBusy,
    documentParsing,
    modelId,
    canSave,
    canSaveToNotes,
    activeDocument,
    contrastViewRef,
    documentWorkspaceRef,
    livePageSnapshotsRef,
    settings,
    updateSettings,
    onSaveContrast,
    onSaveDocument,
    onSaveDocumentToNotes,
    onOpenDocumentPath,
    openDocumentFolderId: section,
    onClearActiveDocument,
    onResetDocumentContent,
    cancelSnapshotsPersist,
    showStatus,
    getPendingPageRemark,
  })

  const statusFallback = buildTranslationPageStatusFallback({
    t,
    error,
    setError,
    documentError,
    setDocumentError,
    saveHint,
    isDocuments,
    documentParsing,
    documentParseProgress,
    documentTranslateProgress,
    documentBusy,
    translating,
    modelId,
    providers,
  })

  return {
    t,
    settings,
    settingsOpen,
    setSettingsOpen,
    isDocuments,
    languages,
    sourceText,
    setSourceText,
    targetText,
    setTargetText,
    documentBusy,
    setDocumentBusy,
    documentParsing,
    setDocumentParsing,
    setDocumentParseProgress,
    setDocumentTranslateProgress,
    setDocumentError,
    documentTotalPages,
    documentCurrentPage,
    setDocumentTotalPages,
    setDocumentCurrentPage,
    contrastViewRef,
    documentWorkspaceRef,
    registerDocumentActions,
    handlePageSnapshotsChange,
    handlePageMetaChange,
    sectionLabel,
    modelId,
    translating,
    canTranslate,
    canParse,
    canSave,
    canAddRemark,
    remarkOpenPage,
    setRemarkOpenPage,
    handleToggleRemark,
    handlePageRemarkChange,
    handleSwapLanguages,
    handleClear,
    handleSave,
    handleSaveToNotes,
    handleOpenDocument,
    handleOpenExternally,
    handleParse,
    handleTranslate,
    handleSaveSettings,
    assistants,
    handleAskAgent: onAskAgent
      ? () => {
          const preferred = settings.assistantId
          const assistantId =
            (preferred && assistants.some((assistant) => assistant.id === preferred)
              ? preferred
              : null) ??
            assistants[0]?.id ??
            null

          const snapshots =
            livePageSnapshotsRef.current.length > 0
              ? livePageSnapshotsRef.current
              : (activeDocument?.pageSnapshots ?? [])
          const pageSnapshot = isDocuments
            ? snapshots.find((item) => item.pageNumber === documentCurrentPage)
            : undefined

          const draftInput = {
            title: isDocuments
              ? (activeDocument?.title || activeDocument?.fileName || '')
              : (activeContrast?.title || ''),
            sourceText,
            targetText,
            pageNumber: isDocuments ? documentCurrentPage : null,
            pageSourceText: pageSnapshot?.sourceText,
            pageTargetText: pageSnapshot?.translatedText,
          }
          onAskAgent(
            assistantId,
            buildChatWithTranslationDraft(draftInput),
            buildTranslationAgentHiddenContext(draftInput),
          )
        }
      : undefined,
    statusFallback,
  }
}
