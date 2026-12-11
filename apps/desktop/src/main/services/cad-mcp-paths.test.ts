import { describe, expect, it } from 'vitest'

import {
  resolveCadMcpDirectory,
  resolveCadVendorRoot,
  resolveSketchupBridgeDirectory,
  resolveSketchupMcpDirectory,
} from './cad-mcp-paths'

describe('cad-mcp-paths', () => {
  it('resolves sketchup vendor mcp_server and su_bridge', () => {
    const root = resolveCadVendorRoot('sketchup')
    expect(root).toBeTruthy()
    expect(resolveSketchupMcpDirectory()).toMatch(/mcp_server$/)
    expect(resolveSketchupBridgeDirectory()).toMatch(/su_bridge$/)
  })

  it('has placeholder vendor dirs without mcp_server until a CAD ships', () => {
    expect(resolveCadVendorRoot('revit')).toBeTruthy()
    expect(resolveCadMcpDirectory('revit')).toBeNull()
  })
})
