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
  canRename?: boolean
  canDelete?: boolean
  moveTargets?: ContextMenuMoveTarget[]
  onClose: () => void
  onRename?: () => void
  onMoveTo?: (kbId: string) => void
  onDelete?: () => void
}

export function KnowledgeSidebarContextMenu({
  x,
  y,
  canRename = false,
  canDelete = true,
  moveTargets = [],
  onClose,
  onRename,
  onMoveTo,
  onDelete,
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
  if (!canRename && !canDelete && !canMove) return null

  return createPortal(
    <>
      <button
        type="button"
        className="tm-group-context-menu-backdrop"
        aria-label={t('knowledgePage.contextMenu.closeMenu')}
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
            {t('sidebar.knowledge.rename')}
          </button>
        ) : null}
        {canMove && onMoveTo ? (
          <ContextMenuMoveSubmenu
            label={t('sidebar.knowledge.moveTo')}
            emptyLabel={t('sidebar.knowledge.moveToEmpty')}
            targets={moveTargets}
            onSelect={onMoveTo}
            onRequestClose={onClose}
          />
        ) : null}
        {canDelete && onDelete ? (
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
            {t('common.delete')}
          </button>
        ) : null}
      </div>
    </>,
    document.body,
  )
}
