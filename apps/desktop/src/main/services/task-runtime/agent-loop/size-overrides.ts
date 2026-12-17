/** User-stated sizes win over drawing sizes, and the difference is recorded. */

import { parseCeiling, parseRoomsFromText } from './brief-model'

export interface SizeConflict {
  target: string
  drawing_mm: number
  user_mm: number
  applied: boolean
}

function spaceSpan(space: Record<string, unknown>): { minX: number; minY: number; maxX: number; maxY: number } | null {
  const bounds = space.bounds && typeof space.bounds === 'object' ? (space.bounds as { min?: unknown; max?: unknown }) : null
  if (Array.isArray(bounds?.min) && Array.isArray(bounds?.max)) {
    return {
      minX: Number(bounds.min[0]),
      minY: Number(bounds.min[1]),
      maxX: Number(bounds.max[0]),
      maxY: Number(bounds.max[1]),
    }
  }
  return null
}

function moveWallEnds(walls: Record<string, Record<string, unknown>>, axis: 0 | 1, from: number, to: number): void {
  for (const wall of Object.values(walls)) {
    const path = Array.isArray(wall.path) ? wall.path : []
    for (const point of path) {
      if (!Array.isArray(point) || point.length < 2) continue
      if (Math.abs(Number(point[axis]) - from) <= 30) point[axis] = to
    }
  }
}

/** Apply explicit room sizes and ceiling height from the current user request. */
export function applyUserSizeOverrides(model: Record<string, unknown>, text: string): SizeConflict[] {
  const conflicts: SizeConflict[] = []
  const metadata = model.metadata && typeof model.metadata === 'object' ? { ...(model.metadata as Record<string, unknown>) } : {}
  const ceiling = parseCeiling(text)
  const drawingCeiling = Number(metadata.ceiling_height)
  if (ceiling && Number.isFinite(drawingCeiling) && Math.abs(drawingCeiling - ceiling) > 20) {
    conflicts.push({ target: '净高', drawing_mm: drawingCeiling, user_mm: ceiling, applied: true })
    metadata.ceiling_height = ceiling
    const walls = model.walls && typeof model.walls === 'object' ? (model.walls as Record<string, Record<string, unknown>>) : {}
    for (const wall of Object.values(walls)) wall.height = ceiling
  } else if (ceiling && !Number.isFinite(drawingCeiling)) {
    metadata.ceiling_height = ceiling
  }

  const spaces = model.spaces && typeof model.spaces === 'object' ? (model.spaces as Record<string, Record<string, unknown>>) : {}
  const walls = model.walls && typeof model.walls === 'object' ? (model.walls as Record<string, Record<string, unknown>>) : {}
  for (const room of parseRoomsFromText(text)) {
    const entry = Object.entries(spaces).find(([, space]) => String(space.name || '') === room.name)
    if (!entry) continue
    const span = spaceSpan(entry[1])
    if (!span) continue
    const width = Math.round(span.maxX - span.minX)
    const depth = Math.round(span.maxY - span.minY)
    if (Math.abs(width - room.widthMm) > 30) {
      conflicts.push({ target: `${room.name}开间`, drawing_mm: width, user_mm: room.widthMm, applied: true })
      const nextMax = span.minX + room.widthMm
      moveWallEnds(walls, 0, span.maxX, nextMax)
      entry[1].bounds = {
        min: [span.minX, span.minY, 0],
        max: [nextMax, span.maxY, ceiling || drawingCeiling || 2800],
      }
      span.maxX = nextMax
    }
    if (Math.abs(depth - room.depthMm) > 30) {
      conflicts.push({ target: `${room.name}进深`, drawing_mm: depth, user_mm: room.depthMm, applied: true })
      const nextMax = span.minY + room.depthMm
      moveWallEnds(walls, 1, span.maxY, nextMax)
      const bounds = entry[1].bounds as { min: number[]; max: number[] }
      entry[1].bounds = { min: bounds.min, max: [bounds.max[0]!, nextMax, bounds.max[2] ?? 2800] }
    }
  }

  if (conflicts.length > 0) metadata.size_conflicts = conflicts
  model.metadata = metadata
  return conflicts
}
