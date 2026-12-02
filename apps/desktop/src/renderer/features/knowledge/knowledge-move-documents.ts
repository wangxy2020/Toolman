import {
  IpcChannel,
  isP2pSharedKnowledgeMirrorDescription,
  type KnowledgeBase,
  type KnowledgeBaseKind,
  type KnowledgeDocument,
} from '@toolman/shared'
import { isOpenableLocalPath } from './knowledge-base-file-panel-utils'
import type { KnowledgeFilePanelItem } from './KnowledgeBaseFilePanel'
import {
  buildStoragePathForKb,
  ensureDefaultFolderKb,
  importFilesToKnowledgeStorage,
} from './knowledge-import-files'
import {
  SYSTEM_DEFAULT_FOLDER_KB_NAME,
  SYSTEM_DEFAULT_FOLDER_KB_NAMES,
} from './knowledge-sidebar-types'

export type KnowledgeMoveDefaultKind = Extract<
  KnowledgeBaseKind,
  'local' | 'sync' | 'local_files'
>

export type KnowledgeMoveTarget =
  | { type: 'default'; kind: KnowledgeMoveDefaultKind }
  | { type: 'kb'; kb: KnowledgeBase }

/** @deprecated Prefer KnowledgeMoveTarget — kept for sync-only call sites */
export type SyncMoveTarget =
  | { type: 'default' }
  | { type: 'kb'; kb: KnowledgeBase }

/** Sidebar folder “移动到” top-level section targets: 本地 / 同步 / 共享. */
export const SIDEBAR_FOLDER_MOVE_KINDS = ['local', 'sync', 'shared'] as const satisfies readonly KnowledgeBaseKind[]

const DEFAULT_MOVABLE_KINDS = new Set<KnowledgeBaseKind>([
  'local',
  'sync',
  'local_files',
  'shared',
])

export function isMovableKnowledgeKind(kind: KnowledgeBaseKind): boolean {
  return DEFAULT_MOVABLE_KINDS.has(kind)
}

export function listKnowledgeMoveKbTargets(options: {
  items: KnowledgeBase[]
  excludeKbId: string | null
  /** Restrict to these kinds. Defaults to all movable kinds. */
  kinds?: readonly KnowledgeBaseKind[]
  /** When false (default), omit system default-folder KBs so callers can add them separately. */
  includeDefaultFolders?: boolean
  /** When true, only KBs with a configured storage path. */
  requireStoragePath?: boolean
}): KnowledgeBase[] {
  const allowed = new Set(options.kinds ?? [...DEFAULT_MOVABLE_KINDS])
  return options.items.filter((item) => {
    if (!allowed.has(item.kind)) return false
    if (item.id === options.excludeKbId) return false
    if (
      item.kind === 'shared' &&
      isP2pSharedKnowledgeMirrorDescription(item.description)
    ) {
      return false
    }
    if (!options.includeDefaultFolders && SYSTEM_DEFAULT_FOLDER_KB_NAMES.has(item.name)) {
      return false
    }
    if (options.requireStoragePath && !item.watchConfig.paths[0]?.trim()) return false
    return true
  })
}

export function encodeKnowledgeMoveTargetId(target: KnowledgeMoveTarget): string {
  if (target.type === 'default') return `__default__:${target.kind}`
  return target.kb.id
}

export function parseKnowledgeMoveTargetId(
  targetId: string,
  items: KnowledgeBase[],
): KnowledgeMoveTarget | null {
  if (targetId.startsWith('__default__:')) {
    const kind = targetId.slice('__default__:'.length) as KnowledgeMoveDefaultKind
    if (kind === 'local' || kind === 'sync' || kind === 'local_files') {
      return { type: 'default', kind }
    }
    return null
  }
  const kb = items.find((item) => item.id === targetId)
  if (!kb || !isMovableKnowledgeKind(kb.kind)) return null
  return { type: 'kb', kb }
}

export function toKnowledgeMoveTarget(target: SyncMoveTarget | KnowledgeMoveTarget): KnowledgeMoveTarget {
  if (target.type === 'kb') return target
  if ('kind' in target && target.kind) return { type: 'default', kind: target.kind }
  return { type: 'default', kind: 'sync' }
}

function rootForKind(
  kind: KnowledgeBaseKind,
  roots: {
    localKnowledgeFolderPath: string | null
    syncKnowledgeFolderPath: string | null
    localFilesFolderPath?: string | null
  },
): string | null {
  if (kind === 'sync') return roots.syncKnowledgeFolderPath
  if (kind === 'local_files') return roots.localFilesFolderPath ?? null
  return roots.localKnowledgeFolderPath
}

export async function resolveKnowledgeMoveTarget(options: {
  workspaceId: string
  target: KnowledgeMoveTarget
  localKnowledgeFolderPath: string | null
  syncKnowledgeFolderPath: string | null
  localFilesFolderPath?: string | null
}): Promise<{ kbId: string; storagePath: string } | null> {
  const {
    workspaceId,
    target,
    localKnowledgeFolderPath,
    syncKnowledgeFolderPath,
    localFilesFolderPath = null,
  } = options

  if (target.type === 'default') {
    const ensured = await ensureDefaultFolderKb(workspaceId, target.kind)
    if (!ensured) return null
    const storagePath = buildStoragePathForKb(ensured.folderPath, SYSTEM_DEFAULT_FOLDER_KB_NAME)
    if (!storagePath) return null
    return { kbId: ensured.kb.id, storagePath }
  }

  const fromWatch = target.kb.watchConfig.paths[0]?.trim()
  if (fromWatch) return { kbId: target.kb.id, storagePath: fromWatch }

  const storagePath = buildStoragePathForKb(
    rootForKind(target.kb.kind, {
      localKnowledgeFolderPath,
      syncKnowledgeFolderPath,
      localFilesFolderPath,
    }),
    target.kb.name,
  )
  if (!storagePath) return null
  return { kbId: target.kb.id, storagePath }
}

export async function resolveSyncMoveTarget(options: {
  workspaceId: string
  target: SyncMoveTarget
  syncKnowledgeFolderPath: string | null
}): Promise<{ kbId: string; storagePath: string } | null> {
  return resolveKnowledgeMoveTarget({
    workspaceId: options.workspaceId,
    target: toKnowledgeMoveTarget(options.target),
    localKnowledgeFolderPath: null,
    syncKnowledgeFolderPath: options.syncKnowledgeFolderPath,
  })
}

async function relocateSelectedDocuments(options: {
  workspaceId: string
  sourceKbId: string
  destKbId: string
  storagePath: string
  movable: Array<{ id: string; absolutePath: string }>
  setError: (message: string | null) => void
}): Promise<{ moved: number; failed: number } | null> {
  if (options.sourceKbId === options.destKbId) {
    options.setError('目标知识库不能与来源相同')
    return null
  }

  const filePaths = options.movable.map((doc) => doc.absolutePath)
  const ingestPaths = await importFilesToKnowledgeStorage({
    workspaceId: options.workspaceId,
    storagePath: options.storagePath,
    filePaths,
    setError: options.setError,
  })
  if (!ingestPaths || ingestPaths.length === 0) return null

  const items = options.movable.flatMap((doc, index) => {
    const destPath = ingestPaths[index]
    if (!destPath) return []
    return [{ documentId: doc.id, destPath }]
  })
  if (items.length === 0) return null

  const relocateResult = await window.api.invoke(IpcChannel.KnowledgeDocumentRelocate, {
    workspaceId: options.workspaceId,
    sourceKbId: options.sourceKbId,
    destKbId: options.destKbId,
    items,
  })
  if (!relocateResult.ok) {
    options.setError(relocateResult.error.message)
    return null
  }

  const relocateData = relocateResult.data as {
    moved: number
    ingested: number
    failed: Array<{ documentId: string; path: string; message: string }>
  }

  return {
    moved: relocateData.moved + relocateData.ingested,
    failed: relocateData.failed.length,
  }
}

export async function moveKnowledgeDocuments(options: {
  workspaceId: string
  sourceKbId: string
  documentIds: string[]
  panelDocuments: KnowledgeFilePanelItem[]
  target: KnowledgeMoveTarget | SyncMoveTarget
  localKnowledgeFolderPath?: string | null
  syncKnowledgeFolderPath: string | null
  localFilesFolderPath?: string | null
  setError: (message: string | null) => void
}): Promise<{ moved: number; failed: number } | null> {
  const movable = options.panelDocuments
    .filter((doc) => options.documentIds.includes(doc.id))
    .filter((doc) => isOpenableLocalPath(doc.absolutePath))
    .map((doc) => ({ id: doc.id, absolutePath: doc.absolutePath as string }))
  if (movable.length === 0) {
    options.setError('selected-files-need-path')
    return null
  }

  const resolved = await resolveKnowledgeMoveTarget({
    workspaceId: options.workspaceId,
    target: toKnowledgeMoveTarget(options.target),
    localKnowledgeFolderPath: options.localKnowledgeFolderPath ?? null,
    syncKnowledgeFolderPath: options.syncKnowledgeFolderPath,
    localFilesFolderPath: options.localFilesFolderPath ?? null,
  })
  if (!resolved) {
    options.setError('目标知识库未就绪，请稍候再试')
    return null
  }

  return relocateSelectedDocuments({
    workspaceId: options.workspaceId,
    sourceKbId: options.sourceKbId,
    destKbId: resolved.kbId,
    storagePath: resolved.storagePath,
    movable,
    setError: options.setError,
  })
}

/** @deprecated Prefer moveKnowledgeDocuments */
export async function moveKnowledgeFilesToSync(options: {
  workspaceId: string
  sourceKbId: string
  documentIds: string[]
  panelDocuments: KnowledgeFilePanelItem[]
  target: SyncMoveTarget
  syncKnowledgeFolderPath: string | null
  localKnowledgeFolderPath?: string | null
  setError: (message: string | null) => void
}): Promise<{ moved: number; failed: number } | null> {
  return moveKnowledgeDocuments(options)
}

export async function moveAllKnowledgeBaseDocuments(options: {
  sourceKb: KnowledgeBase
  destKb: KnowledgeBase
  setError: (message: string | null) => void
}): Promise<{ moved: number; failed: number } | null> {
  const { sourceKb, destKb, setError } = options
  if (sourceKb.id === destKb.id) {
    setError('目标知识库不能与来源相同')
    return null
  }

  const destStorage = destKb.watchConfig.paths[0]?.trim()
  if (!destStorage) {
    setError('目标知识库存储路径未就绪')
    return null
  }

  const listResult = await window.api.invoke(IpcChannel.KnowledgeDocumentList, {
    workspaceId: sourceKb.workspaceId,
    kbId: sourceKb.id,
  })
  if (!listResult.ok) {
    setError(listResult.error.message)
    return null
  }

  const items = (listResult.data as { items: KnowledgeDocument[] }).items ?? []
  const movable = items
    .filter((doc) => isOpenableLocalPath(doc.absolutePath))
    .map((doc) => ({ id: doc.id, absolutePath: doc.absolutePath as string }))
  if (movable.length === 0) {
    setError('该知识库没有可移动的本地文件')
    return null
  }

  return relocateSelectedDocuments({
    workspaceId: sourceKb.workspaceId,
    sourceKbId: sourceKb.id,
    destKbId: destKb.id,
    storagePath: destStorage,
    movable,
    setError,
  })
}
