import { useState } from 'react'

export type ContextMenuMoveTarget = {
  id: string
  label: string
}

type Props = {
  label: string
  emptyLabel: string
  targets: ContextMenuMoveTarget[]
  disabled?: boolean
  onSelect: (targetId: string) => void
  onRequestClose: () => void
}

/** Nested “移动到” flyout matching tm-group-context-menu styles. */
export function ContextMenuMoveSubmenu({
  label,
  emptyLabel,
  targets,
  disabled = false,
  onSelect,
  onRequestClose,
}: Props) {
  const [open, setOpen] = useState(false)
  const moveDisabled = disabled || targets.length === 0

  return (
    <div className="tm-group-context-menu-flyout">
      <button
        type="button"
        className={[
          'tm-group-context-menu-item',
          'tm-group-context-menu-item--submenu',
          moveDisabled ? 'tm-group-context-menu-item--disabled' : '',
        ]
          .filter(Boolean)
          .join(' ')}
        role="menuitem"
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={moveDisabled}
        onClick={() => {
          if (moveDisabled) return
          setOpen((value) => !value)
        }}
      >
        {label}
        <span aria-hidden="true">›</span>
      </button>
      {open ? (
        <div className="tm-group-context-menu tm-group-context-menu--submenu" role="menu">
          {targets.length === 0 ? (
            <div className="tm-group-context-menu-empty">{emptyLabel}</div>
          ) : (
            targets.map((target) => (
              <button
                key={target.id}
                type="button"
                className="tm-group-context-menu-item"
                role="menuitem"
                onClick={() => {
                  onSelect(target.id)
                  onRequestClose()
                }}
              >
                {target.label}
              </button>
            ))
          )}
        </div>
      ) : null}
    </div>
  )
}
