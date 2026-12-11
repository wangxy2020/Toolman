import { IpcChannel, type MessageStreamEvent } from '@toolman/shared'
import { broadcastToAllWindows } from './safe-webcontents-send'

type StreamRelayListener = (event: MessageStreamEvent) => void

const streamRelayListeners = new Set<StreamRelayListener>()

export function addStreamRelayListener(listener: StreamRelayListener): () => void {
  streamRelayListeners.add(listener)
  return () => {
    streamRelayListeners.delete(listener)
  }
}

export function broadcastStreamEvent(event: MessageStreamEvent): void {
  for (const listener of streamRelayListeners) {
    listener(event)
  }

  broadcastToAllWindows(IpcChannel.MessageStream, event)
}

export function broadcastSessionMessagesReload(sessionId: string): void {
  broadcastToAllWindows(IpcChannel.MessageSessionReload, { sessionId })
}
