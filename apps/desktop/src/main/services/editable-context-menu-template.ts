type EditableContextMenuParams = {
  isEditable: boolean
  selectionText?: string
  editFlags?: {
    canUndo?: boolean
    canRedo?: boolean
    canCut?: boolean
    canCopy?: boolean
    canPaste?: boolean
    canSelectAll?: boolean
  }
}

export type EditableContextMenuItem =
  | { role: 'undo' | 'redo' | 'cut' | 'copy' | 'paste' | 'selectAll'; label: string; enabled: boolean }
  | { action: 'askSelection'; label: string; enabled: boolean }
  | { type: 'separator' }

export function shouldAttachEditableContextMenu(contentsUrl: string): boolean {
  return !contentsUrl.startsWith('devtools://')
}

/** Native cut/copy/paste for inputs, textareas, and contenteditable fields. */
export function buildEditableContextMenuTemplate(
  params: EditableContextMenuParams,
): EditableContextMenuItem[] | null {
  const flags = params.editFlags ?? {}
  const hasSelection = Boolean(params.selectionText?.trim())

  if (params.isEditable) {
    const items: EditableContextMenuItem[] = [
      { role: 'undo', label: '撤销', enabled: Boolean(flags.canUndo) },
      { role: 'redo', label: '重做', enabled: Boolean(flags.canRedo) },
      { type: 'separator' },
      { role: 'cut', label: '剪切', enabled: Boolean(flags.canCut) },
      { role: 'copy', label: '复制', enabled: Boolean(flags.canCopy) },
      { role: 'paste', label: '粘贴', enabled: Boolean(flags.canPaste) },
      { type: 'separator' },
      { role: 'selectAll', label: '全选', enabled: Boolean(flags.canSelectAll) },
    ]
    if (hasSelection) {
      items.push({ type: 'separator' }, { action: 'askSelection', label: '去提问', enabled: true })
    }
    return items
  }

  if (hasSelection) {
    return [
      { role: 'copy', label: '复制', enabled: flags.canCopy !== false },
      { role: 'selectAll', label: '全选', enabled: Boolean(flags.canSelectAll) },
      { type: 'separator' },
      { action: 'askSelection', label: '去提问', enabled: true },
    ]
  }

  return null
}
