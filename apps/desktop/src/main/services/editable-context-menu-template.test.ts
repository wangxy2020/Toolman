import { describe, expect, it } from 'vitest'

import {
  buildEditableContextMenuTemplate,
  shouldAttachEditableContextMenu,
} from './editable-context-menu-template'

describe('editable context menu', () => {
  it('skips DevTools contents', () => {
    expect(shouldAttachEditableContextMenu('devtools://devtools/bundled/devtools_app.html')).toBe(
      false,
    )
    expect(shouldAttachEditableContextMenu('http://localhost:5173/')).toBe(true)
  })

  it('builds cut/copy/paste for editable fields', () => {
    expect(
      buildEditableContextMenuTemplate({
        isEditable: true,
        editFlags: {
          canUndo: true,
          canRedo: false,
          canCut: true,
          canCopy: true,
          canPaste: true,
          canSelectAll: true,
        },
      }),
    ).toEqual([
      { role: 'undo', label: '撤销', enabled: true },
      { role: 'redo', label: '重做', enabled: false },
      { type: 'separator' },
      { role: 'cut', label: '剪切', enabled: true },
      { role: 'copy', label: '复制', enabled: true },
      { role: 'paste', label: '粘贴', enabled: true },
      { type: 'separator' },
      { role: 'selectAll', label: '全选', enabled: true },
    ])
  })

  it('offers copy and ask-selection for selected text outside inputs', () => {
    expect(
      buildEditableContextMenuTemplate({
        isEditable: false,
        selectionText: 'copied from a message',
        editFlags: { canCopy: true, canSelectAll: true },
      }),
    ).toEqual([
      { role: 'copy', label: '复制', enabled: true },
      { role: 'selectAll', label: '全选', enabled: true },
      { type: 'separator' },
      { action: 'askSelection', label: '去提问', enabled: true },
    ])
  })

  it('includes ask-selection when editable fields also have selected text', () => {
    const items = buildEditableContextMenuTemplate({
      isEditable: true,
      selectionText: 'selected note text',
      editFlags: { canCopy: true },
    })
    expect(items?.at(-1)).toEqual({ action: 'askSelection', label: '去提问', enabled: true })
  })

  it('does not steal custom list/file context menus', () => {
    expect(
      buildEditableContextMenuTemplate({
        isEditable: false,
        selectionText: '',
      }),
    ).toBeNull()
  })
})
