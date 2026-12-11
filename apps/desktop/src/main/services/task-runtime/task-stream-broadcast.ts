import { IpcChannel, type TaskEvent } from '@toolman/shared'
import { broadcastToAllWindows } from '../safe-webcontents-send'

type TaskStreamRelayListener = (event: TaskEvent) => void

const taskStreamRelayListeners = new Set<TaskStreamRelayListener>()

export function broadcastTaskEvent(event: TaskEvent): void {
  for (const listener of taskStreamRelayListeners) {
    listener(event)
  }

  broadcastToAllWindows(IpcChannel.TaskStream, event)
}
