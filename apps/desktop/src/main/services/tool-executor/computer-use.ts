import {
  checkComputerUsePermissions,
  computerClick,
  computerKey,
  computerScreenshot,
  computerScroll,
  computerType,
} from '../computer-use/computer-use.service'
import { parseArgs } from './types'

export async function executeComputerScreenshot(
  _args: Record<string, unknown>,
): Promise<string> {
  const perms = await checkComputerUsePermissions()
  if (!perms.screenRecordingOk) {
    return `Error: ${perms.guidance}`
  }
  const shot = await computerScreenshot()
  return shot.text
}

export async function executeComputerClick(args: Record<string, unknown>): Promise<string> {
  return computerClick({
    x: Number(args.x),
    y: Number(args.y),
    button:
      args.button === 'right' || args.button === 'middle' || args.button === 'left'
        ? args.button
        : 'left',
    double: Boolean(args.double),
  })
}

export async function executeComputerType(args: Record<string, unknown>): Promise<string> {
  return computerType({ text: String(args.text ?? '') })
}

export async function executeComputerKey(args: Record<string, unknown>): Promise<string> {
  const modifiers = Array.isArray(args.modifiers)
    ? args.modifiers.filter(
        (item): item is 'command' | 'control' | 'option' | 'shift' =>
          item === 'command' || item === 'control' || item === 'option' || item === 'shift',
      )
    : undefined
  return computerKey({ key: String(args.key ?? ''), modifiers })
}

export async function executeComputerScroll(args: Record<string, unknown>): Promise<string> {
  return computerScroll({
    x: args.x !== undefined ? Number(args.x) : undefined,
    y: args.y !== undefined ? Number(args.y) : undefined,
    dx: args.dx !== undefined ? Number(args.dx) : undefined,
    dy: args.dy !== undefined ? Number(args.dy) : undefined,
  })
}

export function parseComputerArgs(argsJson: string): Record<string, unknown> {
  return parseArgs(argsJson)
}
