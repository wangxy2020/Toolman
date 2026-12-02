import { useEffect } from 'react'
import { createPortal } from 'react-dom'
import {
  ContextMenuMoveSubmenu,
  type ContextMenuMoveTarget,
} from '../../components/ContextMenuMoveSubmenu'
import { useI18n } from '../../i18n/useI18n'

interface Props {
  x: number
  y: number
  canDelete: boolean
  canIngest: boolean
  canRename?: boolean
  deleteLabel: string
  moveTargets?: ContextMenuMoveTarget[]
  onClose: () => void
  onDelete: () => void
  onIngest: () => void
  onRename?: () => void
  onMoveTo?: (notebookId: string) => void
}

export function NotesSidebarContextMenu({
  x,
  y,
  canDelete,
  canIngest,
  canRename = true,
  deleteLabel,
  moveTargets = [],
  onClose,
  onDelete,
  onIngest,
  onRename,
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

  const canMove = Boolean(onMoveTo)
  if (!canDelete && !canIngest && !canRename && !canMove) return null

  return createPortal(
    <>
      <button
        type="button"
        className="tm-group-context-menu-backdrop"
        aria-label={t('sidebar.notes.closeMenu')}
        onClick={onClose}
      />
      <div className="tm-group-context-menu" style={{ top: y, left: x }} role="menu">
        {canRename && onRename ? (
          <button
            type="button"
            className="tm-group-context-menu-item"
            role="menuitem"
            onClick={() => {
              onRename()
              onClose()
            }}
          >
            {t('sidebar.notes.rename')}
          </button>
        ) : null}
        {canMove && onMoveTo ? (
          <ContextMenuMoveSubmenu
            label={t('sidebar.notes.moveTo')}
            emptyLabel={t('sidebar.notes.moveToEmpty')}
            targets={moveTargets}
            onSelect={onMoveTo}
            onRequestClose={onClose}
          />
        ) : null}
        {canIngest ? (
          <button
            type="button"
            className="tm-group-context-menu-item"
            role="menuitem"
            onClick={() => {
              onIngest()
              onClose()
            }}
          >
            {t('sidebar.notes.addToKnowledgeMenu')}
          </button>
        ) : null}
        {canDelete ? (
          <button
            type="button"
            className={[
              'tm-group-context-menu-item',
              'tm-group-context-menu-item--danger',
            ].join(' ')}
            role="menuitem"
            onClick={() => {
              onDelete()
              onClose()
            }}
          >
            {deleteLabel}
          </button>
        ) : null}
      </div>
    </>,
    document.body,
  )
}
