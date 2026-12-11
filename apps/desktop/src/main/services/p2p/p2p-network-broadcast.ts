import type { P2pNetworkSnapshot } from '@toolman/shared'
import { broadcastToAllWindows } from '../safe-webcontents-send'

export function broadcastP2pNetworkSnapshotUpdated(snapshot: P2pNetworkSnapshot): void {
  broadcastToAllWindows('p2p:network:snapshot-updated', snapshot)
}
