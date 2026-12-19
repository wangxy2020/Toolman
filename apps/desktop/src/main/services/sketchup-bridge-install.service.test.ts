import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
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

  it('keeps an installed SuBridge identical to the bundled one, and leaves uninstalled machines alone', async () => {
    const root = mkdtempSync(join(tmpdir(), 'tm-su-sync-'))
    tempRoots.push(root)
    const vendorRoot = join(root, 'vendor', 'cad', 'sketchup')
    const bridgeSource = join(vendorRoot, 'su_bridge')
    mkdirSync(join(bridgeSource, 'lib', 'su_bridge', 'entities'), { recursive: true })
    writeFileSync(join(bridgeSource, 'lib', 'su_bridge.rb'), '# bridge\n', 'utf8')
    writeFileSync(join(bridgeSource, 'lib', 'su_bridge', 'entities', 'group_builder.rb'), '# v1\n', 'utf8')
    writeFileSync(join(vendorRoot, 'su_bridge.rb'), '# registrar\n', 'utf8')
    const pluginsDir = join(root, 'Plugins')
    mkdirSync(pluginsDir, { recursive: true })

    vi.doMock('./cad-mcp-paths', () => ({
      resolveCadVendorRoot: () => vendorRoot,
      resolveSketchupBridgeDirectory: () => bridgeSource,
    }))
    const { installSketchupBridge, syncInstalledSketchupBridge } = await import('./sketchup-bridge-install.service')

    expect(syncInstalledSketchupBridge(pluginsDir).updated).toBe(false)
    expect(readdirSync(pluginsDir)).toEqual([])

    installSketchupBridge({ force: true, pluginsDir })
    expect(syncInstalledSketchupBridge(pluginsDir).updated).toBe(false)

    writeFileSync(join(bridgeSource, 'lib', 'su_bridge', 'entities', 'group_builder.rb'), '# v2\n', 'utf8')
    const result = syncInstalledSketchupBridge(pluginsDir)
    expect(result.updated).toBe(true)
    expect(result.backupPath).toBeTruthy()
    expect(readFileSync(join(pluginsDir, 'su_bridge', 'lib', 'su_bridge', 'entities', 'group_builder.rb'), 'utf8')).toBe('# v2\n')
  })
})
