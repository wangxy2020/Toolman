import { useCallback, useMemo, type Dispatch, type SetStateAction } from 'react'
import type { TranslationLanguage } from '@toolman/shared'
import {
  buildTranslationFolderName,
  createDocumentItem,
  createFolderId,
  DEFAULT_TRANSLATION_FOLDER_ID,
  normalizeDocument,
  normalizeRenameTitle,
  normalizeTranslationData,
  uniqueTitle,
  type TranslationData,
  type TranslationDocumentItem,
  type TranslationDocumentPageSnapshot,
  type TranslationFolderItem,
} from './translation-storage'
import { setPageRemark } from './document-page-remarks'
import type { SaveTranslationDocumentInput } from './use-translation-records-types'

type Options = {
  workspaceId: string | null
  untitledLabel: string
  data: TranslationData
  setData: Dispatch<SetStateAction<TranslationData>>
  activeDocumentId: string | null
  setActiveDocumentId: Dispatch<SetStateAction<string | null>>
  setRenameDocumentId: Dispatch<SetStateAction<string | null>>
  setActiveContrastId: Dispatch<SetStateAction<string | null>>
  setRenameContrastId: Dispatch<SetStateAction<string | null>>
  resolveDefaultLanguages: () => [TranslationLanguage, TranslationLanguage]
  documents: TranslationDocumentItem[]
}

export function useTranslationRecordsDocuments(options: Options) {
  const {
    workspaceId,
    untitledLabel,
    data,
    setData,
    activeDocumentId,
    setActiveDocumentId,
    setRenameDocumentId,
    setActiveContrastId,
    setRenameContrastId,
    resolveDefaultLanguages,
    documents,
  } = options

  const activeDocument = useMemo(
    () => documents.find((item) => item.id === activeDocumentId) ?? null,
    [activeDocumentId, documents],
  )

  const createFolder = useCallback((): TranslationFolderItem | null => {
    if (!workspaceId) return null
    const folder: TranslationFolderItem = {
      id: createFolderId(),
      name: buildTranslationFolderName(data.folders),
      createdAt: Date.now(),
    }
    setData((prev) =>
      normalizeTranslationData({
        ...prev,
        folders: [...prev.folders, folder],
      }),
    )
    return folder
  }, [data.folders, setData, workspaceId])

  const renameFolder = useCallback(
    (folderId: string, name: string) => {
      const nextName = normalizeRenameTitle(name, '')
      if (!nextName) return
      setData((prev) =>
        normalizeTranslationData({
          ...prev,
          folders: prev.folders.map((item) =>
            item.id === folderId ? { ...item, name: nextName } : item,
          ),
        }),
      )
    },
    [setData],
  )

  const moveDocument = useCallback(
    (documentId: string, folderId: string) => {
      setData((prev) => {
        if (!prev.folders.some((folder) => folder.id === folderId)) return prev
        return normalizeTranslationData({
          ...prev,
          documents: prev.documents.map((item) =>
            item.id === documentId
              ? { ...item, folderId, updatedAt: Date.now() }
              : item,
          ),
        })
      })
    },
    [setData],
  )

  const deleteFolder = useCallback(
    (folderId: string) => {
      if (folderId === DEFAULT_TRANSLATION_FOLDER_ID) return
      setData((prev) => {
        const folder = prev.folders.find((item) => item.id === folderId)
        if (!folder || folder.isDefault) return prev
        return normalizeTranslationData({
          ...prev,
          folders: prev.folders.filter((item) => item.id !== folderId),
          documents: prev.documents.filter((item) => item.folderId !== folderId),
        })
      })
      setActiveDocumentId((current) => {
        if (!current) return null
        const stillExists = data.documents.some(
          (item) => item.id === current && item.folderId !== folderId,
        )
        return stillExists ? current : null
      })
      setRenameDocumentId(null)
    },
    [data.documents, setActiveDocumentId, setData, setRenameDocumentId],
  )

  const openDocument = useCallback(
    (
      filePath: string,
      folderId: string = DEFAULT_TRANSLATION_FOLDER_ID,
    ): TranslationDocumentItem | null => {
      if (!workspaceId || !filePath.trim()) return null
      const resolvedFolderId =
        data.folders.some((folder) => folder.id === folderId)
          ? folderId
          : DEFAULT_TRANSLATION_FOLDER_ID

      const existing = data.documents.find(
        (item) => item.workspaceId === workspaceId && item.filePath === filePath,
      )
      if (existing) {
        if (existing.folderId !== resolvedFolderId) {
          setData((prev) =>
            normalizeTranslationData({
              ...prev,
              documents: prev.documents.map((item) =>
                item.id === existing.id
                  ? { ...item, folderId: resolvedFolderId, updatedAt: Date.now() }
                  : item,
              ),
            }),
          )
        }
        setActiveDocumentId(existing.id)
        setRenameDocumentId(null)
        return { ...existing, folderId: resolvedFolderId }
      }

      const document = createDocumentItem(
        workspaceId,
        filePath,
        resolveDefaultLanguages(),
        resolvedFolderId,
      )
      const titled = normalizeDocument(
        {
          ...document,
          title: uniqueTitle(document.fileName, data.documents, workspaceId),
        },
        workspaceId,
      )

      setData((prev) =>
        normalizeTranslationData({
          ...prev,
          documents: [titled, ...prev.documents],
        }),
      )
      setActiveDocumentId(titled.id)
      setRenameDocumentId(null)
      return titled
    },
    [
      data.documents,
      data.folders,
      resolveDefaultLanguages,
      setActiveDocumentId,
      setData,
      setRenameDocumentId,
      workspaceId,
    ],
  )

  const selectDocument = useCallback(
    (documentId: string) => {
      setActiveDocumentId(documentId)
      setRenameDocumentId(null)
    },
    [setActiveDocumentId, setRenameDocumentId],
  )

  const clearActiveDocument = useCallback(() => {
    setActiveDocumentId(null)
    setRenameDocumentId(null)
  }, [setActiveDocumentId, setRenameDocumentId])

  /** Wipe parse/translate bodies so the next open of the same file starts fresh. */
  const resetDocumentContent = useCallback(
    (documentId: string) => {
      if (!workspaceId || !documentId) return
      setData((prev) => {
        const existing = prev.documents.find((item) => item.id === documentId)
        if (!existing) return prev
        return {
          ...prev,
          documents: prev.documents.map((item) =>
            item.id === documentId
              ? normalizeDocument(
                  {
                    ...item,
                    sourceText: '',
                    targetText: '',
                    pageSnapshots: [],
                    updatedAt: Date.now(),
                  },
                  workspaceId,
                )
              : item,
          ),
        }
      })
    },
    [setData, workspaceId],
  )

  const enterDocumentsSection = useCallback(() => {
    setRenameContrastId(null)
    setRenameDocumentId(null)
    setActiveContrastId(null)
    setActiveDocumentId(documents[0]?.id ?? null)
  }, [
    documents,
    setActiveContrastId,
    setActiveDocumentId,
    setRenameContrastId,
    setRenameDocumentId,
  ])

  const startRenameDocument = useCallback(
    (documentId: string) => {
      setRenameDocumentId(documentId)
    },
    [setRenameDocumentId],
  )

  const cancelRenameDocument = useCallback(() => {
    setRenameDocumentId(null)
  }, [setRenameDocumentId])

  const renameDocumentRaw = useCallback(
    (documentId: string, title: string) => {
      setData((prev) => ({
        ...prev,
        documents: prev.documents.map((item) =>
          item.id === documentId ? { ...item, title, updatedAt: Date.now() } : item,
        ),
      }))
      setRenameDocumentId(null)
    },
    [setData, setRenameDocumentId],
  )

  const renameDocument = useCallback(
    (documentId: string, title: string) => {
      const existing = data.documents.find((item) => item.id === documentId)
      renameDocumentRaw(
        documentId,
        normalizeRenameTitle(title, existing?.title ?? untitledLabel),
      )
    },
    [data.documents, renameDocumentRaw, untitledLabel],
  )

  const saveDocument = useCallback(
    (input: SaveTranslationDocumentInput): string | null => {
      if (!workspaceId || !activeDocumentId) return null
      const hasSnapshots = Boolean(input.pageSnapshots && input.pageSnapshots.length > 0)
      if (!input.sourceText.trim() && !input.targetText.trim() && !hasSnapshots) return null

      const now = Date.now()
      let saved = false
      setData((prev) => {
        const existing = prev.documents.find((item) => item.id === activeDocumentId)
        if (!existing) return prev

        saved = true
        return {
          ...prev,
          documents: prev.documents.map((item) =>
            item.id === activeDocumentId
              ? normalizeDocument(
                  {
                    ...item,
                    sourceText: input.sourceText || item.sourceText,
                    targetText: input.targetText || item.targetText,
                    pageSnapshots: hasSnapshots ? input.pageSnapshots : item.pageSnapshots,
                    pageRemarks: 'pageRemarks' in input ? input.pageRemarks : item.pageRemarks,
                    languages: input.languages,
                    updatedAt: now,
                  },
                  workspaceId,
                )
              : item,
          ),
        }
      })
      return saved ? activeDocumentId : null
    },
    [activeDocumentId, setData, workspaceId],
  )

  const updateDocumentSourceText = useCallback(
    (documentId: string, sourceText: string): void => {
      if (!workspaceId) return
      setData((prev) => {
        const existing = prev.documents.find((item) => item.id === documentId)
        if (!existing || existing.sourceText === sourceText) return prev
        return {
          ...prev,
          documents: prev.documents.map((item) =>
            item.id === documentId
              ? normalizeDocument({ ...item, sourceText }, workspaceId)
              : item,
          ),
        }
      })
    },
    [setData, workspaceId],
  )

  const updateDocumentPageSnapshots = useCallback(
    (
      documentId: string,
      pageSnapshots: TranslationDocumentPageSnapshot[],
      extras?: { sourceText?: string; targetText?: string },
    ): void => {
      if (!workspaceId || pageSnapshots.length === 0) return
      setData((prev) => {
        const existing = prev.documents.find((item) => item.id === documentId)
        if (!existing) return prev
        const sameSnapshots =
          JSON.stringify(existing.pageSnapshots ?? null) === JSON.stringify(pageSnapshots)
        const sameSource =
          extras?.sourceText === undefined || extras.sourceText === existing.sourceText
        const sameTarget =
          extras?.targetText === undefined || extras.targetText === existing.targetText
        if (sameSnapshots && sameSource && sameTarget) return prev
        return {
          ...prev,
          documents: prev.documents.map((item) =>
            item.id === documentId
              ? normalizeDocument(
                  {
                    ...item,
                    pageSnapshots,
                    ...(extras?.sourceText !== undefined ? { sourceText: extras.sourceText } : {}),
                    ...(extras?.targetText !== undefined ? { targetText: extras.targetText } : {}),
                    updatedAt: Date.now(),
                  },
                  workspaceId,
                )
              : item,
          ),
        }
      })
    },
    [setData, workspaceId],
  )

  const updateDocumentPageRemark = useCallback(
    (documentId: string, pageNumber: number, text: string): void => {
      if (!workspaceId) return
      setData((prev) => {
        const existing = prev.documents.find((item) => item.id === documentId)
        if (!existing) return prev
        const pageRemarks = setPageRemark(existing.pageRemarks, pageNumber, text)
        if (JSON.stringify(existing.pageRemarks ?? null) === JSON.stringify(pageRemarks ?? null)) {
          return prev
        }
        return {
          ...prev,
          documents: prev.documents.map((item) =>
            item.id === documentId
              ? normalizeDocument({ ...item, pageRemarks, updatedAt: Date.now() }, workspaceId)
              : item,
          ),
        }
      })
    },
    [setData, workspaceId],
  )

  const deleteDocument = useCallback(
    (documentId: string) => {
      setData((prev) => ({
        ...prev,
        documents: prev.documents.filter((item) => item.id !== documentId),
      }))
      setActiveDocumentId((current) => (current === documentId ? null : current))
      setRenameDocumentId((current) => (current === documentId ? null : current))
    },
    [setActiveDocumentId, setData, setRenameDocumentId],
  )

  return {
    activeDocument,
    createFolder,
    renameFolder,
    deleteFolder,
    moveDocument,
    openDocument,
    selectDocument,
    clearActiveDocument,
    resetDocumentContent,
    enterDocumentsSection,
    startRenameDocument,
    cancelRenameDocument,
    renameDocument,
    saveDocument,
    updateDocumentSourceText,
    updateDocumentPageSnapshots,
    updateDocumentPageRemark,
    deleteDocument,
  }
}
