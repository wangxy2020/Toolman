/** Room cameras for presentation captures. */

export interface RoomCamera {
  room: string
  eye: [number, number, number]
  target: [number, number, number]
  shot: string
}

function span(space: Record<string, unknown>): { min: [number, number]; max: [number, number] } | null {
  const bounds = space.bounds && typeof space.bounds === 'object' ? (space.bounds as { min?: unknown; max?: unknown }) : null
  if (Array.isArray(bounds?.min) && Array.isArray(bounds?.max) && bounds.min.length >= 2 && bounds.max.length >= 2) {
    return {
      min: [Number(bounds.min[0]), Number(bounds.min[1])],
      max: [Number(bounds.max[0]), Number(bounds.max[1])],
    }
  }
  const footprint = Array.isArray(space.footprint) ? space.footprint : []
  const xs = footprint.map((point) => (Array.isArray(point) ? Number(point[0]) : NaN)).filter((value) => Number.isFinite(value))
  const ys = footprint.map((point) => (Array.isArray(point) ? Number(point[1]) : NaN)).filter((value) => Number.isFinite(value))
  if (xs.length < 2 || ys.length < 2) return null
  return { min: [Math.min(...xs), Math.min(...ys)], max: [Math.max(...xs), Math.max(...ys)] }
}

/** Prefer living room and master bedroom, then the remaining rooms. */
export function planRoomCameras(model: Record<string, unknown>): RoomCamera[] {
  const spaces = model.spaces && typeof model.spaces === 'object' ? (model.spaces as Record<string, Record<string, unknown>>) : {}
  const ranked = Object.entries(spaces)
    .map(([id, space]) => ({ id, space: space ?? {}, name: String(space?.name || id) }))
    .sort((a, b) => rank(a.name) - rank(b.name))
  const cameras: RoomCamera[] = []
  for (const item of ranked) {
    const box = span(item.space)
    if (!box) continue
    const cx = (box.min[0] + box.max[0]) / 2
    const cy = (box.min[1] + box.max[1]) / 2
    const depth = Math.max(box.max[1] - box.min[1], 800)
    cameras.push({
      room: item.name,
      eye: [cx, box.min[1] + Math.min(900, depth * 0.28), 1600],
      target: [cx, cy, 1200],
      shot: `scripts/su_phases/presentation_${safe(item.name)}.png`,
    })
  }
  return cameras
}

function rank(name: string): number {
  if (name.includes('客厅')) return 0
  if (name.includes('主卧')) return 1
  return 2
}

function safe(name: string): string {
  return name.replace(/[^\w\u4e00-\u9fff]+/g, '_')
}

export function requiredPresentationRooms(cameras: RoomCamera[]): RoomCamera[] {
  const preferred = cameras.filter((camera) => camera.room.includes('客厅') || camera.room.includes('主卧'))
  return (preferred.length > 0 ? preferred : cameras).slice(0, 2)
}
