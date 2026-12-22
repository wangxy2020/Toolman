import { app, BrowserWindow, Menu, type MenuItemConstructorOptions, type WebContents } from 'electron'
import type { ContextMenuParams } from 'electron'
import { UI_ASK_SELECTION_CHANNEL } from '@toolman/shared'

import {
  buildEditableContextMenuTemplate,
  shouldAttachEditableContextMenu,
} from './editable-context-menu-template'

let attached = false

export function attachEditableContextMenus(): void {
  if (attached) return
  attached = true

  app.on('web-contents-created', (_event, contents) => {
    contents.on('context-menu', (_menuEvent, params) => {
      showEditableContextMenu(contents, params)
    })
  })
}

function showEditableContextMenu(contents: WebContents, params: ContextMenuParams): void {
  if (contents.isDestroyed()) return
  if (!shouldAttachEditableContextMenu(contents.getURL())) return

  const template = buildEditableContextMenuTemplate(params)
  if (!template) return

  const selectedText = params.selectionText?.trim() ?? ''
  const menuItems: MenuItemConstructorOptions[] = template.map((item) => {
    if ('type' in item) return { type: 'separator' }
    if ('action' in item) {
      return {
        label: item.label,
        enabled: item.enabled,
        click: () => {
          if (!contents.isDestroyed() && selectedText) {
            contents.send(UI_ASK_SELECTION_CHANNEL, { text: selectedText })
          }
        },
      }
    }
    return { role: item.role, label: item.label, enabled: item.enabled }
  })

  const window = BrowserWindow.fromWebContents(contents)
  Menu.buildFromTemplate(menuItems).popup({ window: window ?? undefined })
}
