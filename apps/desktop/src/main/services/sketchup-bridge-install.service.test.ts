import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const tempRoots: string[] = []

afterEach(() => {
  vi.restoreAllMocks()
  vi.resetModules()
  for (const root of tempRoots.splice(0, tempRoots.length)) {
    rmSync(root, { recursive: true, force: true })
  }
})

describe('sketchup-bridge-install.service', () => {
  it('copies su_bridge.rb + su_bridge/ into a Plugins directory', async () => {
    const root = mkdtempSync(join(tmpdir(), 'tm-su-bridge-'))
    tempRoots.push(root)

    const vendorRoot = join(root, 'vendor', 'cad', 'sketchup')
    const bridgeSource = join(vendorRoot, 'su_bridge')
    mkdirSync(join(bridgeSource, 'lib'), { recursive: true })
    writeFileSync(join(bridgeSource, 'lib', 'su_bridge.rb'), "# bridge\n", 'utf8')
    writeFileSync(
      join(vendorRoot, 'su_bridge.rb'),
      "# registrar\nrequire 'extensions.rb'\n",
      'utf8',
    )

    const pluginsDir = join(root, 'Plugins')
    mkdirSync(pluginsDir, { recursive: true })

    vi.doMock('./cad-mcp-paths', () => ({
      resolveCadVendorRoot: () => vendorRoot,
      resolveSketchupBridgeDirectory: () => bridgeSource,
    }))

    const { getSketchupBridgeStatus, installSketchupBridge } = await import(
      './sketchup-bridge-install.service'
    )

    const status = getSketchupBridgeStatus()
    expect(status.sourceReady).toBe(true)
    expect(status.sourceBridgeDir).toBe(bridgeSource)

    const result = installSketchupBridge({ force: true, pluginsDir })
    expect(result.installed).toBe(true)
    expect(result.pluginsDir).toBe(pluginsDir)
    expect(readFileSync(join(pluginsDir, 'su_bridge.rb'), 'utf8')).toContain('registrar')
    expect(readFileSync(join(result.target, 'lib', 'su_bridge.rb'), 'utf8')).toContain('bridge')
  })
})
