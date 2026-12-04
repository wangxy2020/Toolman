import { BrowserWindow } from 'electron'
import {
  IpcChannel,
  type TranslationDocumentParsePageStreamEvent,
} from '@toolman/shared'

/** Push one OCR'd page so the dual-pane UI can paint before the batch IPC returns. */
export function broadcastTranslationParsePage(
  event: TranslationDocumentParsePageStreamEvent,
): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send(IpcChannel.TranslationDocumentParsePageStream, event)
    }
  }
}
