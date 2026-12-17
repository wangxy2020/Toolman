/** Camera path for a room walkthrough. */

export interface WalkFrame {
  eye: [number, number, number]
  target: [number, number, number]
}

interface RoomStop {
  name: string
  center: [number, number]
}

function centerOf(space: Record<string, unknown>): [number, number] | null {
  if (Array.isArray(space.center) && space.center.length >= 2) {
    return [Number(space.center[0]), Number(space.center[1])]
  }
  const bounds = space.bounds && typeof space.bounds === 'object' ? (space.bounds as { min?: unknown; max?: unknown }) : null
  if (Array.isArray(bounds?.min) && Array.isArray(bounds?.max)) {
    return [(Number(bounds.min[0]) + Number(bounds.max[0])) / 2, (Number(bounds.min[1]) + Number(bounds.max[1])) / 2]
  }
  return null
}

function stops(model: Record<string, unknown>): RoomStop[] {
  const spaces = model.spaces && typeof model.spaces === 'object' ? (model.spaces as Record<string, Record<string, unknown>>) : {}
  return Object.entries(spaces)
    .map(([id, space]) => {
      const center = centerOf(space ?? {})
      return center ? { name: String(space?.name || id), center } : null
    })
    .filter((item): item is RoomStop => Boolean(item))
}

/** Visit rooms from the entry side, then walk the centers in west-to-east order. */
export function planWalkthrough(model: Record<string, unknown>, framesPerLeg = 6): { rooms: string[]; frames: WalkFrame[] } {
  const rooms = stops(model).sort((a, b) => a.center[0] - b.center[0] || a.center[1] - b.center[1])
  const frames: WalkFrame[] = []
  for (let index = 0; index < rooms.length; index += 1) {
    const current = rooms[index]!
    const next = rooms[index + 1] ?? current
    const steps = index === rooms.length - 1 ? 1 : framesPerLeg
    for (let step = 0; step < steps; step += 1) {
      const t = steps === 1 ? 0 : step / steps
      const x = current.center[0] + (next.center[0] - current.center[0]) * t
      const y = current.center[1] + (next.center[1] - current.center[1]) * t
      const lookX = current.center[0] + (next.center[0] - current.center[0]) * Math.min(1, t + 0.35)
      const lookY = current.center[1] + (next.center[1] - current.center[1]) * Math.min(1, t + 0.35)
      frames.push({ eye: [x, y, 1600], target: [lookX, lookY, 1400] })
    }
  }
  return { rooms: rooms.map((room) => room.name), frames }
}

export const WALKTHROUGH_FPS = 6
export const WALKTHROUGH_PATH = 'scripts/su_phases/walkthrough.mp4'
