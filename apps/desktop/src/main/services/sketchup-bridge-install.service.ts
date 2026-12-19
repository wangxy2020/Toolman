import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import {
  SketchupBridgeInstallInputSchema,
  SketchupBridgeInstallOutputSchema,
  SketchupBridgeStatusOutputSchema,
  type SketchupBridgeInstallOutput,
  type SketchupBridgeStatusOutput,
} from '@toolman/shared'

import {
  resolveCadVendorRoot,
  resolveSketchupBridgeDirectory,
} from './cad-mcp-paths'

const LOADER_NAME = 'su_bridge.rb'
const BRIDGE_DIR_NAME = 'su_bridge'
const VERSION_RE = /\bSketchUp\s+(\d{4})\b/i

function sketchupVersionFromName(name: string): string | null {
  const match = VERSION_RE.exec(name)
  return match?.[1] ?? null
}

function versionSortValue(version: string | null): number {
  if (!version) return -1
  const n = Number.parseInt(version, 10)
  return Number.isFinite(n) ? n : -1
}

function resolveSketchupLoaderSource(): string | null {
  const root = resolveCadVendorRoot('sketchup')
  if (!root) return null
  const loader = join(root, LOADER_NAME)
  return existsSync(loader) ? loader : null
}

function windowsSketchupPluginDirs(): string[] {
  const appData = process.env.APPDATA
  if (!appData) return []
  const root = join(appData, 'SketchUp')
  if (!existsSync(root)) return []
  const out: string[] = []
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const plugins = join(root, entry.name, 'SketchUp', 'Plugins')
    if (existsSync(plugins)) out.push(plugins)
  }
  return out
}

function macSketchupPluginDirs(home = homedir()): string[] {
  const support = join(home, 'Library', 'Application Support')
  const out: string[] = []
  if (!existsSync(support)) return out

  for (const entry of readdirSync(support, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith('SketchUp ')) continue
    const plugins = join(support, entry.name, 'SketchUp', 'Plugins')
    if (existsSync(plugins)) out.push(plugins)
  }

  const legacyRoot = join(support, 'SketchUp')
  if (existsSync(legacyRoot)) {
    for (const entry of readdirSync(legacyRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith('SketchUp ')) continue
      const plugins = join(legacyRoot, entry.name, 'SketchUp', 'Plugins')
      if (existsSync(plugins)) out.push(plugins)
    }
  }
  return out
}

function listPluginDirs(): string[] {
  return process.platform === 'win32' ? windowsSketchupPluginDirs() : macSketchupPluginDirs()
}

function listSketchupVersions(): string[] {
  const versions = new Set<string>()
  for (const dir of listPluginDirs()) {
    const supportName = dir.split(/[/\\]/).find((part) => /^SketchUp(\s+\d{4})?$/i.test(part))
    const fromPath = supportName ? sketchupVersionFromName(supportName) : null
    if (fromPath) versions.add(fromPath)
  }
  return [...versions].sort((a, b) => versionSortValue(b) - versionSortValue(a))
}

function pluginsDirForVersion(version: string, home = homedir()): string {
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA ?? join(home, 'AppData', 'Roaming')
    return join(appData, 'SketchUp', `SketchUp ${version}`, 'SketchUp', 'Plugins')
  }
  return join(home, 'Library', 'Application Support', `SketchUp ${version}`, 'SketchUp', 'Plugins')
}

function resolveTargetPluginsDir(sketchupVersion?: string): string {
  if (sketchupVersion) return pluginsDirForVersion(sketchupVersion)

  const detected = listPluginDirs()
  if (detected.length > 0) {
    return [...detected].sort((a, b) => {
      const va = sketchupVersionFromName(a.split(/[/\\]/).find((p) => /^SketchUp/i.test(p)) ?? '') ?? '0'
      const vb = sketchupVersionFromName(b.split(/[/\\]/).find((p) => /^SketchUp/i.test(p)) ?? '') ?? '0'
      return versionSortValue(vb) - versionSortValue(va)
    })[0]!
  }

  const versions = listSketchupVersions()
  return pluginsDirForVersion(versions[0] ?? '2024')
}

function timestampedBackupPath(path: string): string {
  const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14)
  let candidate = `${path}.backup-${stamp}`
  let n = 1
  while (existsSync(candidate)) {
    candidate = `${path}.backup-${stamp}-${n}`
    n += 1
  }
  return candidate
}

function enableLoaderPreference(pluginsDir: string): void {
  if (process.platform !== 'darwin') return
  const preferencesPath = join(pluginsDir, '..', 'PrivatePreferences.json')
  if (!existsSync(preferencesPath)) return
  try {
    const data = JSON.parse(readFileSync(preferencesPath, 'utf8')) as Record<string, unknown>
    const computer = (data['This Computer Only'] ??= {}) as Record<string, unknown>
    const extensions = (computer.Extensions ??= {}) as Record<string, unknown>
    if (extensions[LOADER_NAME] === 1) return
    extensions[LOADER_NAME] = 1
    writeFileSync(preferencesPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
  } catch {
    // Preference tweak is best-effort; install still succeeds without it.
  }
}

export function getSketchupBridgeStatus(): SketchupBridgeStatusOutput {
  const bridgeDir = resolveSketchupBridgeDirectory()
  const loaderSource = resolveSketchupLoaderSource()
  const versions = listSketchupVersions()
  const pluginsDir = versions.length > 0 || listPluginDirs().length > 0
    ? resolveTargetPluginsDir(versions[0])
    : null
  const installedBridge = pluginsDir ? join(pluginsDir, BRIDGE_DIR_NAME) : null
  const installedLoader = pluginsDir ? join(pluginsDir, LOADER_NAME) : null

  return SketchupBridgeStatusOutputSchema.parse({
    sourceReady: Boolean(bridgeDir && loaderSource && existsSync(join(bridgeDir, 'lib', 'su_bridge.rb'))),
    sourceBridgeDir: bridgeDir,
    sourceLoaderPath: loaderSource,
    pluginsDir,
    installed: Boolean(
      installedBridge &&
        installedLoader &&
        existsSync(installedBridge) &&
        existsSync(installedLoader),
    ),
    loaderPresent: Boolean(installedLoader && existsSync(installedLoader)),
    bridgePresent: Boolean(installedBridge && existsSync(installedBridge)),
    sketchupVersions: versions,
  })
}

function rubyFilesUnder(root: string, prefix = ''): Map<string, string> {
  const files = new Map<string, string>()
  if (!existsSync(root)) return files
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    const full = join(root, entry.name)
    if (entry.isDirectory()) {
      for (const [key, value] of rubyFilesUnder(full, rel)) files.set(key, value)
    } else if (entry.name.endsWith('.rb')) {
      files.set(rel, readFileSync(full, 'utf8'))
    }
  }
  return files
}

function sameRubyTree(left: string, right: string): boolean {
  const a = rubyFilesUnder(left)
  const b = rubyFilesUnder(right)
  if (a.size !== b.size) return false
  for (const [rel, content] of a) if (b.get(rel) !== content) return false
  return true
}

interface SketchupBridgeSyncResult {
  updated: boolean
  pluginsDir?: string
  backupPath?: string | null
}

/**
 * Where SuBridge is already installed, keep it identical to the bundled source
 * (backing up the old copy). Never installs where the user has not installed it.
 */
export function syncInstalledSketchupBridge(
  pluginsDir = resolveTargetPluginsDir(listSketchupVersions()[0]),
): SketchupBridgeSyncResult {
  const bridgeSource = resolveSketchupBridgeDirectory()
  const loaderSource = resolveSketchupLoaderSource()
  if (!bridgeSource || !loaderSource) return { updated: false }
  const target = join(pluginsDir, BRIDGE_DIR_NAME)
  const loader = join(pluginsDir, LOADER_NAME)
  if (!existsSync(target) || !existsSync(loader)) return { updated: false }
  const current =
    sameRubyTree(join(bridgeSource, 'lib'), join(target, 'lib')) &&
    readFileSync(loaderSource, 'utf8') === readFileSync(loader, 'utf8')
  if (current) return { updated: false, pluginsDir }
  const result = installSketchupBridge({ pluginsDir, force: true })
  return { updated: true, pluginsDir, backupPath: result.backupPath }
}

export function installSketchupBridge(input: unknown): SketchupBridgeInstallOutput {
  const data = SketchupBridgeInstallInputSchema.parse(input ?? {})
  const bridgeSource = resolveSketchupBridgeDirectory()
  const loaderSource = resolveSketchupLoaderSource()
  if (!bridgeSource || !loaderSource) {
    throw new Error('未找到 Toolman 内置的 SuBridge 源文件（vendor/cad/sketchup）')
  }
  if (!existsSync(join(bridgeSource, 'lib', 'su_bridge.rb'))) {
    throw new Error(`SuBridge 源目录无效: ${bridgeSource}`)
  }

  const pluginsDir = data.pluginsDir?.trim()
    ? data.pluginsDir.trim()
    : resolveTargetPluginsDir(data.sketchupVersion)
  const target = join(pluginsDir, BRIDGE_DIR_NAME)
  const loader = join(pluginsDir, LOADER_NAME)
  let backupPath: string | null = null
  let loaderBackupPath: string | null = null

  mkdirSync(pluginsDir, { recursive: true })

  const exists = existsSync(target) || existsSync(loader)
  if (exists && !data.force) {
    throw new Error(`SuBridge 已安装在 ${pluginsDir}。请勾选覆盖安装，或先手动删除后重试。`)
  }

  if (existsSync(target)) {
    backupPath = timestampedBackupPath(target)
    renameSync(target, backupPath)
  }
  if (existsSync(loader)) {
    loaderBackupPath = timestampedBackupPath(loader)
    renameSync(loader, loaderBackupPath)
  }

  // Fresh copy — ignore local ruby/python junk if present in source tree.
  cpSync(bridgeSource, target, {
    recursive: true,
    filter: (src) => {
      const base = src.split(/[/\\]/).pop() ?? ''
      if (base === '.git' || base === '.bundle' || base === 'vendor' || base === '__pycache__') {
        return false
      }
      if (base.endsWith('.gem') || base.endsWith('.log') || base === '.DS_Store') return false
      return true
    },
  })
  // Prefer Toolman registrar (SketchupExtension + loader.rb auto-start).
  cpSync(loaderSource, loader)

  // Ensure loader.rb exists even on older copies.
  const loaderRb = join(target, 'loader.rb')
  if (!existsSync(loaderRb)) {
    writeFileSync(
      loaderRb,
      [
        '# frozen_string_literal: true',
        "bridge_rb = File.join(__dir__, 'lib', 'su_bridge.rb')",
        'load bridge_rb',
        'SuBridge.start',
        '',
      ].join('\n'),
      'utf8',
    )
  }

  enableLoaderPreference(pluginsDir)

  // Drop empty leftover dirs from failed partial copies (best-effort).
  if (backupPath && existsSync(backupPath) && readdirSync(backupPath).length === 0) {
    rmSync(backupPath, { recursive: true, force: true })
    backupPath = null
  }

  return SketchupBridgeInstallOutputSchema.parse({
    installed: true,
    pluginsDir,
    target,
    loader,
    backupPath,
    loaderBackupPath,
    message:
      `已安装 SuBridge 到 ${pluginsDir}。请重启 SketchUp；之后启动会自动 SuBridge.start。` +
      '升级 Toolman 后若 Bridge 有改动，可再次点「安装 / 更新 SuBridge」。',
  })
}
