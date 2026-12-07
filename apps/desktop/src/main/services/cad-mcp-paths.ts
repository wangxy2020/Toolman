import { existsSync } from 'node:fs'
import { join } from 'node:path'

import type { CadMcpAppId } from '@toolman/shared'

/**
 * Resolve vendor/cad/{app} for CAD MCP modules.
 * Layout: vendor/cad/{app}/mcp_server (+ bridge/, optional skills/).
 */
export function resolveCadVendorRoot(app: CadMcpAppId): string | null {
  const candidates = [
    ...(process.resourcesPath ? [join(process.resourcesPath, 'cad', app)] : []),
    join(__dirname, '..', '..', '..', '..', '..', 'vendor', 'cad', app),
    join(process.cwd(), 'vendor', 'cad', app),
    join(process.cwd(), '..', '..', 'vendor', 'cad', app),
  ]

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

export function resolveCadMcpDirectory(app: CadMcpAppId): string | null {
  const root = resolveCadVendorRoot(app)
  if (!root) return null
  const mcpDir = join(root, 'mcp_server')
  return existsSync(mcpDir) ? mcpDir : null
}

export function resolveSketchupMcpDirectory(): string | null {
  return resolveCadMcpDirectory('sketchup')
}

/** SuBridge Ruby plugin root (`vendor/cad/sketchup/su_bridge`) for install / doctor. */
export function resolveSketchupBridgeDirectory(): string | null {
  const root = resolveCadVendorRoot('sketchup')
  if (!root) return null
  const bridgeDir = join(root, 'su_bridge')
  return existsSync(bridgeDir) ? bridgeDir : null
}
