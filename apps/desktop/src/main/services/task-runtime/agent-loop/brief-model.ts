/** No-drawing briefs become the same design_model the floorplan pipeline already executes. */

import { parseFinishesFromText } from './finishes'

export interface BriefRoom {
  id: string
  name: string
  type: string
  widthMm: number
  depthMm: number
}

export interface BriefCompileInput {
  text?: string
  rooms?: unknown
  ceilingHeightMm?: unknown
  wallThicknessMm?: unknown
}

export interface BriefCompileResult {
  status: 'ready' | 'needs_input'
  missing: string[]
  assumptions: string[]
  rooms: BriefRoom[]
  ceilingHeightMm: number | null
  model: Record<string, unknown> | null
}

const DRAWING_SOURCE =
  /平面图|图纸|户型图|dwg|dxf|\.pdf|floor\s*plan|手绘|草图|扫描|\.png|\.jpe?g|\.webp|\.tiff?/i

const ROOM_NAME =
  '客厅|餐厅|厨房|卫生间|主卫|次卫|主卧|次卧\\d*|卧室|书房|阳台|玄关|走廊|储藏'

const ROOM_TYPES: Record<string, string> = {
  客厅: 'living_room',
  餐厅: 'dining_room',
  厨房: 'kitchen',
  卫生间: 'bathroom',
  主卫: 'bathroom',
  次卫: 'bathroom',
  主卧: 'bedroom',
  次卧: 'bedroom',
  卧室: 'bedroom',
  书房: 'office',
  阳台: 'balcony',
  玄关: 'hallway',
  走廊: 'hallway',
  储藏: 'storage',
}

const DEFAULT_WALL_MM = 200
const DOOR_WIDTH_MM = 900
const DOOR_HEIGHT_MM = 2100
const WINDOW_WIDTH_MM = 1500
const WINDOW_HEIGHT_MM = 1400
const WINDOW_SILL_MM = 900
const CEILING_DROP_MM = 150

function userText(text: string): string {
  return text.split(/【前序分析摘要】|【已确认的建模路径】/)[0].trim()
}

/** Drawing jobs stay on the parse path. A bare room shell stays on the edit path. */
export function looksLikeSketchUpBriefModelGoal(goal: string): boolean {
  const text = userText(goal)
  const withoutNoDrawing = text.replace(/没有图纸|无图纸|不用图纸/g, '')
  if (!text || DRAWING_SOURCE.test(withoutNoDrawing)) return false
  if (!/建模|落模|建一套|做模型|生成模型|sketch\s*up|\bsu\b/i.test(text)) return false
  return /没有图纸|无图纸|按我(?:说|的要求|给的)|三室|两室|一室|两厅|客厅|主卧|次卧|卧室|厨房|卫生间/.test(text)
}

function toMm(value: number, unit: string | undefined): number {
  const normalized = (unit ?? '').toLowerCase()
  if (normalized === 'mm' || normalized === '毫米') return Math.round(value)
  if (normalized === 'm' || normalized === '米') return Math.round(value * 1000)
  return value <= 30 ? Math.round(value * 1000) : Math.round(value)
}

function roomType(name: string): string {
  const key = Object.keys(ROOM_TYPES).find((item) => name.startsWith(item))
  return key ? ROOM_TYPES[key]! : 'other'
}

function roomId(name: string, used: Set<string>): string {
  const base = roomType(name) === 'other' ? 'room' : roomType(name)
  let id = base
  let index = 2
  while (used.has(id)) {
    id = `${base}_${index}`
    index += 1
  }
  used.add(id)
  return id
}

function expandProgram(text: string): string[] {
  if (/三室/.test(text) && /两厅/.test(text)) return ['客厅', '餐厅', '主卧', '次卧1', '次卧2', '厨房', '卫生间']
  if (/两室/.test(text) && /一厅|两厅/.test(text)) return ['客厅', '主卧', '次卧', '厨房', '卫生间']
  if (/一室/.test(text) && /一厅/.test(text)) return ['客厅', '卧室', '厨房', '卫生间']
  return []
}

export function parseCeiling(text: string): number | null {
  const match = text.match(/(?:净高|层高|天花高)\s*(\d+(?:\.\d+)?)\s*(mm|毫米|m|米)?/i)
  if (!match) return null
  return toMm(Number(match[1]), match[2])
}

export function parseRoomsFromText(text: string): Array<{ name: string; widthMm: number; depthMm: number }> {
  const found: Array<{ name: string; widthMm: number; depthMm: number }> = []
  const pattern = new RegExp(
    `(${ROOM_NAME})\\s*(?:宽)?\\s*(\\d+(?:\\.\\d+)?)\\s*(mm|毫米|m|米)?\\s*[x×*乘]\\s*(?:深)?\\s*(\\d+(?:\\.\\d+)?)\\s*(mm|毫米|m|米)?`,
    'gi',
  )
  for (const match of text.matchAll(pattern)) {
    found.push({
      name: match[1]!,
      widthMm: toMm(Number(match[2]), match[3]),
      depthMm: toMm(Number(match[4]), match[5]),
    })
  }
  return found
}

function roomsFromArgs(value: unknown): Array<{ name: string; widthMm: number; depthMm: number }> {
  if (!Array.isArray(value)) return []
  const rooms: Array<{ name: string; widthMm: number; depthMm: number }> = []
  for (const item of value) {
    if (!item || typeof item !== 'object') continue
    const row = item as Record<string, unknown>
    const name = typeof row.name === 'string' ? row.name.trim() : ''
    const width = Number(row.width_mm ?? row.widthMm)
    const depth = Number(row.depth_mm ?? row.depthMm)
    if (!name || !Number.isFinite(width) || !Number.isFinite(depth) || width <= 0 || depth <= 0) continue
    rooms.push({ name, widthMm: Math.round(width), depthMm: Math.round(depth) })
  }
  return rooms
}

function positiveMm(value: unknown): number | null {
  const numeric = Number(value)
  return Number.isFinite(numeric) && numeric > 0 ? Math.round(numeric) : null
}

interface WallSeg {
  id: string
  x1: number
  y1: number
  x2: number
  y2: number
}

function segKey(wall: WallSeg): string {
  const a = `${wall.x1},${wall.y1}`
  const b = `${wall.x2},${wall.y2}`
  return a < b ? `${a}|${b}` : `${b}|${a}`
}

function wallLength(wall: WallSeg): number {
  return Math.hypot(wall.x2 - wall.x1, wall.y2 - wall.y1)
}

function openingFits(wall: WallSeg, width: number): boolean {
  return wallLength(wall) >= width + 400
}

/** Lay rooms in one south-aligned row. Shared partitions are emitted once. */
export function compileBriefModel(input: BriefCompileInput): BriefCompileResult {
  const text = userText(input.text ?? '')
  const assumptions: string[] = []
  const missing: string[] = []
  const parsed = roomsFromArgs(input.rooms)
  const fromText = parsed.length > 0 ? parsed : parseRoomsFromText(text)
  const sized = new Map(fromText.map((room) => [room.name, room]))
  const program = expandProgram(text)
  const names = program.length > 0 ? program : fromText.map((room) => room.name)
  if (names.length === 0) missing.push('各房间名称，以及每个房间的开间和进深')

  const rooms: BriefRoom[] = []
  const used = new Set<string>()
  for (const name of names) {
    const size = sized.get(name) ?? fromText.find((room) => room.name === name)
    if (!size) {
      missing.push(`${name}的开间和进深`)
      continue
    }
    rooms.push({
      id: roomId(name, used),
      name,
      type: roomType(name),
      widthMm: size.widthMm,
      depthMm: size.depthMm,
    })
  }
  for (const room of fromText) {
    if (rooms.some((item) => item.name === room.name)) continue
    rooms.push({
      id: roomId(room.name, used),
      name: room.name,
      type: roomType(room.name),
      widthMm: room.widthMm,
      depthMm: room.depthMm,
    })
  }

  const ceilingHeightMm = positiveMm(input.ceilingHeightMm) ?? parseCeiling(text)
  if (!ceilingHeightMm) missing.push('净高')
  const wallThicknessMm = positiveMm(input.wallThicknessMm) ?? DEFAULT_WALL_MM
  if (!positiveMm(input.wallThicknessMm) && !/墙厚/.test(text)) {
    assumptions.push(`墙厚按 ${wallThicknessMm}mm`)
  }
  assumptions.push('房间按给出顺序从西向东排成一列，南侧对齐')
  assumptions.push('开间和进深按墙中线尺寸')
  assumptions.push('入户门在第一间南墙，其余房间在西侧隔墙开门，每间北墙开一扇窗')
  assumptions.push(`吊顶底标高比净高低 ${CEILING_DROP_MM}mm`)

  if (missing.length > 0 || rooms.length === 0 || !ceilingHeightMm) {
    return { status: 'needs_input', missing, assumptions, rooms, ceilingHeightMm, model: null }
  }

  const walls: WallSeg[] = []
  const seen = new Map<string, WallSeg>()
  const addWall = (id: string, x1: number, y1: number, x2: number, y2: number) => {
    const wall = { id, x1, y1, x2, y2 }
    const key = segKey(wall)
    const existing = seen.get(key)
    if (existing) return existing
    seen.set(key, wall)
    walls.push(wall)
    return wall
  }

  const spaces: Record<string, unknown> = {}
  const ceilingZones: Record<string, unknown> = {}
  const openings: Record<string, unknown> = {}
  let x = 0
  const southWalls: WallSeg[] = []
  const northWalls: WallSeg[] = []
  const westWalls: WallSeg[] = []

  rooms.forEach((room, index) => {
    const x2 = x + room.widthMm
    southWalls.push(addWall(`${room.id}_south`, x, 0, x2, 0))
    northWalls.push(addWall(`${room.id}_north`, x, room.depthMm, x2, room.depthMm))
    westWalls.push(addWall(index === 0 ? `${room.id}_west` : `${rooms[index - 1]!.id}_east`, x, 0, x, room.depthMm))
    if (index === rooms.length - 1) addWall(`${room.id}_east`, x2, 0, x2, room.depthMm)
    spaces[room.id] = {
      type: room.type,
      name: room.name,
      bounds: { min: [x, 0, 0], max: [x2, room.depthMm, ceilingHeightMm] },
      center: [x + room.widthMm / 2, room.depthMm / 2, 0],
      footprint: [
        [x, 0, 0],
        [x2, 0, 0],
        [x2, room.depthMm, 0],
        [x, room.depthMm, 0],
      ],
      source: { kind: 'brief' },
    }
    ceilingZones[`ceiling_${room.id}`] = {
      id: `ceiling_${room.id}`,
      room: room.name,
      kind: 'drop_ceiling',
      label_point: [x + room.widthMm / 2, room.depthMm / 2],
      bottom_mm: ceilingHeightMm - CEILING_DROP_MM,
      polygon: [
        [x, 0],
        [x2, 0],
        [x2, room.depthMm],
        [x, room.depthMm],
      ],
    }
    x = x2
  })

  const placeOpening = (
    id: string,
    type: 'door' | 'window',
    wall: WallSeg,
    width: number,
    height: number,
    sill: number,
  ) => {
    if (!openingFits(wall, width)) {
      assumptions.push(`${id} 所在墙短于洞口，未开设`)
      return
    }
    openings[id] = {
      type,
      host_wall: wall.id,
      offset: Math.round((wallLength(wall) - width) / 2),
      width,
      height: Math.min(height, ceilingHeightMm - sill - 50),
      sill_height: sill,
      layer: type === 'door' ? 'Doors' : 'Windows',
      representation: 'hosted',
      source: { kind: 'brief' },
    }
  }

  placeOpening('entry_door', 'door', southWalls[0]!, DOOR_WIDTH_MM, DOOR_HEIGHT_MM, 0)
  rooms.forEach((room, index) => {
    if (index > 0) placeOpening(`door_${room.id}`, 'door', westWalls[index]!, DOOR_WIDTH_MM, DOOR_HEIGHT_MM, 0)
    placeOpening(`window_${room.id}`, 'window', northWalls[index]!, WINDOW_WIDTH_MM, WINDOW_HEIGHT_MM, WINDOW_SILL_MM)
  })

  const wallRecords: Record<string, unknown> = {}
  for (const wall of walls) {
    wallRecords[wall.id] = {
      path: [
        [wall.x1, wall.y1, 0],
        [wall.x2, wall.y2, 0],
      ],
      height: ceilingHeightMm,
      thickness: wallThicknessMm,
      alignment: 'center',
      layer: 'Walls',
      unit: 'mm',
      coordinate_system: 'project_world',
      base_elevation: 0,
      source: { kind: 'brief' },
    }
  }

  const now = new Date().toISOString()
  return {
    status: 'ready',
    missing: [],
    assumptions,
    rooms,
    ceilingHeightMm,
    model: {
      version: '1.0',
      project_name: 'brief_model',
      created_at: now,
      updated_at: now,
      metadata: {
        style: '',
        ceiling_height: ceilingHeightMm,
        units: 'mm',
        source_kind: 'brief',
        brief_assumptions: assumptions,
      },
      spaces,
      walls: wallRecords,
      openings,
      components: {},
      lighting: {},
      ceiling_zones: ceilingZones,
      ...(parseFinishesFromText(text) ? { finishes: parseFinishesFromText(text) } : {}),
      quality_flags: [],
      semantic_anchors: {},
      layers: {},
    },
  }
}
