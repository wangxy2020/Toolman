import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { platform } from 'node:os'

const execFileAsync = promisify(execFile)

export const COMPUTER_USE_IMAGE_MARKER = '__TOOLMAN_COMPUTER_IMAGE__:'

export type ComputerScreenshotResult = {
  text: string
  /** data URL for vision injection; never put full base64 in tool display text alone */
  dataUrl: string
  width: number
  height: number
}

function assertMacOS(): void {
  if (platform() !== 'darwin') {
    throw new Error('Computer Use 当前仅支持 macOS')
  }
}

async function runOsascript(source: string): Promise<string> {
  const { stdout } = await execFileAsync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', source], {
    timeout: 30_000,
    maxBuffer: 4 * 1024 * 1024,
  })
  return stdout.trim()
}

export async function checkComputerUsePermissions(): Promise<{
  screenRecordingOk: boolean
  accessibilityOk: boolean
  guidance: string
}> {
  assertMacOS()
  let screenRecordingOk = false
  let accessibilityOk = false
  try {
    const dir = await mkdtemp(join(tmpdir(), 'tm-cu-perm-'))
    const path = join(dir, 'probe.png')
    try {
      await execFileAsync('/usr/sbin/screencapture', ['-x', '-t', 'png', path], { timeout: 10_000 })
      const buf = await readFile(path)
      screenRecordingOk = buf.length > 64
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  } catch {
    screenRecordingOk = false
  }

  try {
    await runOsascript(`
      ObjC.import('Cocoa');
      Application('System Events').processes.length;
      'ok'
    `)
    accessibilityOk = true
  } catch {
    accessibilityOk = false
  }

  const missing: string[] = []
  if (!screenRecordingOk) missing.push('屏幕录制')
  if (!accessibilityOk) missing.push('辅助功能')
  const guidance =
    missing.length === 0
      ? '屏幕录制与辅助功能权限可用。'
      : `请在「系统设置 → 隐私与安全性」中为 Toolman 开启：${missing.join('、')}。开启后重新尝试。`

  return { screenRecordingOk, accessibilityOk, guidance }
}

function parsePngSize(buf: Buffer): { width: number; height: number } {
  if (buf.length < 24 || buf.toString('ascii', 1, 4) !== 'PNG') {
    return { width: 0, height: 0 }
  }
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  }
}

export async function computerScreenshot(): Promise<ComputerScreenshotResult> {
  assertMacOS()
  const dir = await mkdtemp(join(tmpdir(), 'tm-cu-shot-'))
  const path = join(dir, 'screen.png')
  try {
    await execFileAsync('/usr/sbin/screencapture', ['-x', '-t', 'png', path], {
      timeout: 15_000,
    })
    const buf = await readFile(path)
    if (buf.length < 64) {
      throw new Error('截图失败：可能缺少「屏幕录制」权限')
    }
    const { width, height } = parsePngSize(buf)
    const dataUrl = `data:image/png;base64,${buf.toString('base64')}`
    const text = [
      `已截取桌面画面 ${width}x${height}。下一轮将附带图像供观察。`,
      '请根据图像决定下一步 click/type/key/scroll；不要猜测屏幕内容。',
      `${COMPUTER_USE_IMAGE_MARKER}${dataUrl}`,
    ].join('\n')
    return { text, dataUrl, width, height }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (/not authorized|denied|permission/i.test(message)) {
      throw new Error('截图失败：请授予 Toolman「屏幕录制」权限后重试')
    }
    throw error instanceof Error ? error : new Error(message)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

export async function computerClick(args: {
  x: number
  y: number
  button?: 'left' | 'right' | 'middle'
  double?: boolean
}): Promise<string> {
  assertMacOS()
  const x = Math.round(Number(args.x))
  const y = Math.round(Number(args.y))
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    throw new Error('computer_click 需要有效的 x/y 坐标')
  }
  const button = args.button ?? 'left'
  const clickCount = args.double ? 2 : 1
  const buttonMap = { left: 0, right: 1, middle: 2 } as const
  const downMap = { left: 1, right: 3, middle: 25 } as const
  const upMap = { left: 2, right: 4, middle: 26 } as const
  const mouseButton = buttonMap[button]
  const downType = downMap[button]
  const upType = upMap[button]

  await runOsascript(`
    ObjC.import('Cocoa');
    var point = $.CGPointMake(${x}, ${y});
    var move = $.CGEventCreateMouseEvent(null, $.kCGEventMouseMoved, point, ${mouseButton});
    $.CGEventPost($.kCGHIDEventTap, move);
    for (var i = 1; i <= ${clickCount}; i++) {
      var down = $.CGEventCreateMouseEvent(null, ${downType}, point, ${mouseButton});
      $.CGEventSetIntegerValueField(down, $.kCGMouseEventClickState, i);
      $.CGEventPost($.kCGHIDEventTap, down);
      var up = $.CGEventCreateMouseEvent(null, ${upType}, point, ${mouseButton});
      $.CGEventSetIntegerValueField(up, $.kCGMouseEventClickState, i);
      $.CGEventPost($.kCGHIDEventTap, up);
    }
    'clicked'
  `)
  return `已在 (${x}, ${y}) ${args.double ? '双击' : '单击'} ${button} 键`
}

export async function computerType(args: { text: string }): Promise<string> {
  assertMacOS()
  const text = String(args.text ?? '')
  if (!text) throw new Error('computer_type 需要 text')
  const dir = await mkdtemp(join(tmpdir(), 'tm-cu-type-'))
  const path = join(dir, 'text.txt')
  try {
    await writeFile(path, text, 'utf8')
    // Prefer clipboard paste for Unicode; falls back to keystroke for ASCII-ish.
    await runOsascript(`
      ObjC.import('AppKit');
      ObjC.import('Foundation');
      var str = $.NSString.stringWithContentsOfFileEncodingError(${JSON.stringify(path)}, $.NSUTF8StringEncoding, null);
      var pb = $.NSPasteboard.generalPasteboard;
      pb.clearContents;
      pb.setStringForType(str, $.NSPasteboardTypeString);
      Application('System Events').keystroke('v', { using: 'command down' });
      'typed'
    `)
    return `已输入 ${text.length} 个字符（经剪贴板粘贴）`
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`输入失败（需「辅助功能」权限）：${message}`)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

const KEY_MAP: Record<string, string> = {
  return: 'return',
  enter: 'return',
  tab: 'tab',
  escape: 'escape',
  esc: 'escape',
  delete: 'delete',
  backspace: 'delete',
  space: 'space',
  up: 'up arrow',
  down: 'down arrow',
  left: 'left arrow',
  right: 'right arrow',
}

export async function computerKey(args: {
  key: string
  modifiers?: Array<'command' | 'control' | 'option' | 'shift'>
}): Promise<string> {
  assertMacOS()
  const raw = String(args.key ?? '').trim().toLowerCase()
  if (!raw) throw new Error('computer_key 需要 key')
  const keyName = KEY_MAP[raw] ?? (raw.length === 1 ? raw : raw)
  const mods = (args.modifiers ?? []).map((m) => `${m} down`)
  const usingClause = mods.length > 0 ? `, { using: [${mods.map((m) => `'${m}'`).join(', ')}] }` : ''
  await runOsascript(`
    Application('System Events').keystroke(${JSON.stringify(keyName)}${usingClause});
    'keyed'
  `)
  return `已按下按键 ${keyName}${mods.length ? `（${mods.join('+')}）` : ''}`
}

export async function computerScroll(args: {
  x?: number
  y?: number
  dx?: number
  dy?: number
}): Promise<string> {
  assertMacOS()
  const x = Math.round(Number(args.x ?? 0))
  const y = Math.round(Number(args.y ?? 0))
  const dx = Math.round(Number(args.dx ?? 0))
  const dy = Math.round(Number(args.dy ?? 0))
  if (dx === 0 && dy === 0) throw new Error('computer_scroll 需要 dx 或 dy')

  await runOsascript(`
    ObjC.import('Cocoa');
    var point = $.CGPointMake(${Number.isFinite(x) ? x : 0}, ${Number.isFinite(y) ? y : 0});
    var event = $.CGEventCreateScrollWheelEvent(null, $.kCGScrollEventUnitPixel, 2, ${-dy}, ${-dx});
    if (${Number.isFinite(x) && Number.isFinite(y) ? 'true' : 'false'}) {
      $.CGEventSetLocation(event, point);
    }
    $.CGEventPost($.kCGHIDEventTap, event);
    'scrolled'
  `)
  return `已滚动 dx=${dx} dy=${dy}${Number.isFinite(x) ? ` @(${x},${y})` : ''}`
}

/** Strip image payload from tool display / history text. */
export function stripComputerUseImageMarker(result: string): string {
  const idx = result.indexOf(COMPUTER_USE_IMAGE_MARKER)
  if (idx < 0) return result
  return result.slice(0, idx).trimEnd()
}

export function extractComputerUseDataUrl(result: string): string | null {
  const idx = result.indexOf(COMPUTER_USE_IMAGE_MARKER)
  if (idx < 0) return null
  const dataUrl = result.slice(idx + COMPUTER_USE_IMAGE_MARKER.length).trim()
  return dataUrl.startsWith('data:image/') ? dataUrl : null
}
