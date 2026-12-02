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
  moveTargets: ContextMenuMoveTarget[]
  onClose: () => void
  onRename: () => void
  onMoveTo: (folderId: string) => void
  onAddToKnowledge: () => void
  onDelete: () => void
}

export function TranslationSidebarContextMenu({
  x,
  y,
  moveTargets,
  onClose,
  onRename,
  onMoveTo,
  onAddToKnowledge,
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

  return createPortal(
    <>
      <button
        type="button"
        className="tm-group-context-menu-backdrop"
        aria-label={t('translationPage.sidebar.closeMenu')}
        onClick={onClose}
      />
      <div className="tm-group-context-menu" style={{ top: y, left: x }} role="menu">
        <button
          type="button"
          className="tm-group-context-menu-item"
          role="menuitem"
          onClick={() => {
            onRename()
            onClose()
          }}
        >
          {t('translationPage.sidebar.rename')}
        </button>
        <ContextMenuMoveSubmenu
          label={t('translationPage.sidebar.moveTo')}
          emptyLabel={t('translationPage.sidebar.moveToEmpty')}
          targets={moveTargets}
          onSelect={onMoveTo}
          onRequestClose={onClose}
        />
        <button
          type="button"
          className="tm-group-context-menu-item"
          role="menuitem"
          onClick={() => {
            onAddToKnowledge()
            onClose()
          }}
        >
          {t('translationPage.sidebar.addToKnowledge')}
        </button>
        <button
          type="button"
          className={['tm-group-context-menu-item', 'tm-group-context-menu-item--danger'].join(' ')}
          role="menuitem"
          onClick={() => {
            onDelete()
            onClose()
          }}
        >
          {t('translationPage.sidebar.delete')}
        </button>
      </div>
    </>,
    document.body,
  )
}
