import { IpcChannel } from '@toolman/shared'
import type { PendingDedupDelete } from './knowledge-dedup-types'
import type { TranslateFn } from '../../i18n/I18nProvider'

/** Must stay ≤ KnowledgeFileDedupDeleteInputSchema filePaths.max. */
export const DEDUP_DELETE_BATCH_SIZE = 200

export async function openDedupPath(path: string): Promise<void> {
  await window.api.invoke(IpcChannel.AppShellOpenPath, { path })
}

export async function openDedupParentFolder(path: string): Promise<void> {
  const normalized = path.replace(/[/\\]+$/, '')
  const index = Math.max(normalized.lastIndexOf('/'), normalized.lastIndexOf('\\'))
  if (index <= 0) return
  await openDedupPath(normalized.slice(0, index))
}

function chunkPaths(paths: string[], size: number): string[][] {
  if (paths.length === 0) return []
  const batches: string[][] = []
  for (let index = 0; index < paths.length; index += size) {
    batches.push(paths.slice(index, index + size))
  }
  return batches
}

export async function deleteDedupFiles(
  workspaceId: string,
  pendingDelete: PendingDedupDelete,
  t: TranslateFn,
): Promise<{ ok: true; clearSelection: boolean } | { ok: false; error: string }> {
  const filePaths = pendingDelete.kind === 'selected' ? pendingDelete.paths : [pendingDelete.path]
  const batches = chunkPaths(filePaths, DEDUP_DELETE_BATCH_SIZE)

  let deleted = 0
  const failed: Array<{ path: string; message: string }> = []

  for (const batch of batches) {
    const result = await window.api.invoke(IpcChannel.KnowledgeFileDedupDelete, {
      workspaceId,
      filePaths: batch,
    })

    if (!result.ok) {
      return { ok: false, error: result.error.message }
    }

    const data = result.data as {
      deleted: number
      failed: Array<{ path: string; message: string }>
    }
    deleted += data.deleted
    failed.push(...data.failed)
  }

  if (pendingDelete.kind === 'selected' && failed.length > 0) {
    return {
      ok: false,
      error: t('knowledgePage.dedup.deletePartialResult', {
        deleted,
        failed: failed.length,
      }),
    }
  }

  return { ok: true, clearSelection: pendingDelete.kind === 'selected' }
}
