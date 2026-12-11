import { BrowserWindow } from 'electron'

/** Send IPC only when the window and its render frame are still alive. */
export function safeWebContentsSend(
  win: BrowserWindow,
  channel: string,
  ...args: unknown[]
): boolean {
  if (win.isDestroyed()) return false
  const contents = win.webContents
  if (!contents || contents.isDestroyed()) return false
  try {
    contents.send(channel, ...args)
    return true
  } catch {
    // Frame can disappear between isDestroyed() checks and send() (reload / crash).
    return false
  }
}

export function broadcastToAllWindows(channel: string, ...args: unknown[]): void {
  for (const win of BrowserWindow.getAllWindows()) {
    safeWebContentsSend(win, channel, ...args)
  }
}
