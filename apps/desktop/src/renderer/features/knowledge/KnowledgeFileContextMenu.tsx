import { useEffect, useMemo } from 'react'
import { createPortal } from 'react-dom'
import type { KnowledgeBase } from '@toolman/shared'
import {
  ContextMenuMoveSubmenu,
  type ContextMenuMoveTarget,
} from '../../components/ContextMenuMoveSubmenu'
import { useI18n } from '../../i18n/useI18n'
import {
  encodeKnowledgeMoveTargetId,
  type KnowledgeMoveDefaultKind,
  type KnowledgeMoveTarget,
} from './knowledge-move-documents'

interface Props {
  x: number
  y: number
  selectedCount: number
  documentCount: number
  reindexAllDisabled?: boolean
  moveTargets: KnowledgeBase[]
  defaultMoveTargets?: Array<{ kind: KnowledgeMoveDefaultKind; label: string }>
  onClose: () => void
  onSelectAll: () => void
  onClearSelection: () => void
  onDeleteSelected: () => void
  onReindexSelected?: () => void
  onReindexAll?: () => void
  onMoveTo?: (target: KnowledgeMoveTarget) => void
}

export function KnowledgeFileContextMenu({
  x,
  y,
  selectedCount,
  documentCount,
  reindexAllDisabled = false,
  moveTargets,
  defaultMoveTargets = [],
  onClose,
  onSelectAll,
  onClearSelection,
  onDeleteSelected,
  onReindexSelected,
  onReindexAll,
  onMoveTo,
}: Props) {
  const { t } = useI18n()

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [onClose])

  const submenuTargets = useMemo(() => {
    const items: ContextMenuMoveTarget[] = []
    for (const entry of defaultMoveTargets) {
      items.push({
        id: encodeKnowledgeMoveTargetId({ type: 'default', kind: entry.kind }),
        label: entry.label,
      })
    }
    for (const kb of moveTargets) {
      items.push({
        id: encodeKnowledgeMoveTargetId({ type: 'kb', kb }),
        label: kb.name,
      })
    }
    return items
  }, [defaultMoveTargets, moveTargets])

  const targetById = useMemo(() => {
    const map = new Map<string, KnowledgeMoveTarget>()
    for (const entry of defaultMoveTargets) {
      const target: KnowledgeMoveTarget = { type: 'default', kind: entry.kind }
      map.set(encodeKnowledgeMoveTargetId(target), target)
    }
    for (const kb of moveTargets) {
      const target: KnowledgeMoveTarget = { type: 'kb', kb }
      map.set(encodeKnowledgeMoveTargetId(target), target)
    }
    return map
  }, [defaultMoveTargets, moveTargets])

  if (documentCount === 0) return null

  return createPortal(
    <>
      <button
        type="button"
        className="tm-group-context-menu-backdrop"
        aria-label={t('knowledgePage.contextMenu.closeMenu')}
        onClick={onClose}
      />
      <div className="tm-group-context-menu" style={{ top: y, left: x }} role="menu">
        <button
          type="button"
          className="tm-group-context-menu-item"
          role="menuitem"
          onClick={() => {
            onSelectAll()
            onClose()
          }}
        >
          {t('knowledgePage.contextMenu.selectAll')}
        </button>
        <button
          type="button"
          className={[
            'tm-group-context-menu-item',
            selectedCount === 0 ? 'tm-group-context-menu-item--disabled' : '',
          ]
            .filter(Boolean)
            .join(' ')}
          role="menuitem"
          disabled={selectedCount === 0}
          onClick={() => {
            if (selectedCount === 0) return
            onClearSelection()
            onClose()
          }}
        >
          {t('knowledgePage.contextMenu.clearSelection')}
        </button>
        <button
          type="button"
          className={[
            'tm-group-context-menu-item',
            'tm-group-context-menu-item--danger',
            selectedCount === 0 ? 'tm-group-context-menu-item--disabled' : '',
          ]
            .filter(Boolean)
            .join(' ')}
          role="menuitem"
          disabled={selectedCount === 0}
          onClick={() => {
            if (selectedCount === 0) return
            onDeleteSelected()
            onClose()
          }}
        >
          {t('knowledgePage.contextMenu.deleteSelected')}
          {selectedCount > 0 ? ` (${selectedCount})` : ''}
        </button>
        {onReindexSelected ? (
          <button
            type="button"
            className={[
              'tm-group-context-menu-item',
              selectedCount === 0 || reindexAllDisabled ? 'tm-group-context-menu-item--disabled' : '',
            ]
              .filter(Boolean)
              .join(' ')}
            role="menuitem"
            disabled={selectedCount === 0 || reindexAllDisabled}
            onClick={() => {
              if (selectedCount === 0 || reindexAllDisabled) return
              onReindexSelected()
              onClose()
            }}
          >
            {t('knowledgePage.contextMenu.reindexSelected')}
            {selectedCount > 0 ? ` (${selectedCount})` : ''}
          </button>
        ) : null}
        {onMoveTo ? (
          <ContextMenuMoveSubmenu
            label={t('knowledgePage.contextMenu.moveTo')}
            emptyLabel={t('knowledgePage.contextMenu.moveToEmpty')}
            targets={submenuTargets}
            disabled={selectedCount === 0}
            onSelect={(targetId) => {
              const target = targetById.get(targetId)
              if (target) onMoveTo(target)
            }}
            onRequestClose={onClose}
          />
        ) : null}
        {onReindexAll ? (
          <button
            type="button"
            className="tm-group-context-menu-item"
            role="menuitem"
            disabled={reindexAllDisabled}
            onClick={() => {
              if (reindexAllDisabled) return
              onReindexAll()
              onClose()
            }}
          >
            {t('knowledgePage.contextMenu.reindexAll')}
          </button>
        ) : null}
      </div>
    </>,
    document.body,
  )
}
