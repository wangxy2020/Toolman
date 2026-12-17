/** Switch, socket, and pipe layout written into design_model.mep. */

export interface MepDevice {
  id: string
  kind: 'switch' | 'socket' | 'light' | 'water' | 'drain'
  name: string
  room: string
  position: [number, number, number]
  size: [number, number, number]
  inferred: boolean
}

export interface MepPipe {
  id: string
  kind: 'power' | 'water' | 'drain'
  name: string
  room: string
  start: [number, number, number]
  end: [number, number, number]
  inferred: boolean
}

export interface MepLayout {
  devices: Record<string, MepDevice>
  pipes: Record<string, MepPipe>
  pending_confirmation: string[]
}

interface SpaceBox {
  id: string
  name: string
  type: string
  min: [number, number]
  max: [number, number]
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function spaceBox(id: string, space: Record<string, unknown>): SpaceBox | null {
  const bounds = space.bounds && typeof space.bounds === 'object' ? (space.bounds as Record<string, unknown>) : null
  const min = Array.isArray(bounds?.min) ? bounds.min : null
  const max = Array.isArray(bounds?.max) ? bounds.max : null
  if (min && max && num(min[0]) != null && num(min[1]) != null && num(max[0]) != null && num(max[1]) != null) {
    return {
      id,
      name: String(space.name || id),
      type: String(space.type || ''),
      min: [Number(min[0]), Number(min[1])],
      max: [Number(max[0]), Number(max[1])],
    }
  }
  const footprint = Array.isArray(space.footprint) ? space.footprint : []
  const xs = footprint.map((point) => (Array.isArray(point) ? num(point[0]) : null)).filter((value): value is number => value != null)
  const ys = footprint.map((point) => (Array.isArray(point) ? num(point[1]) : null)).filter((value): value is number => value != null)
  if (xs.length < 2 || ys.length < 2) return null
  return {
    id,
    name: String(space.name || id),
    type: String(space.type || ''),
    min: [Math.min(...xs), Math.min(...ys)],
    max: [Math.max(...xs), Math.max(...ys)],
  }
}

function kindFromName(name: string, domain: string): MepDevice['kind'] | null {
  if (/开关/.test(name)) return 'switch'
  if (/插座|面板/.test(name)) return 'socket'
  if (/灯位|灯具/.test(name)) return 'light'
  if (/给水|冷水|热水/.test(name)) return 'water'
  if (/排水|地漏/.test(name)) return 'drain'
  if (domain === 'plumbing') return 'water'
  if (domain === 'electrical') return 'socket'
  return null
}

function roomOf(point: [number, number], spaces: SpaceBox[], fallback: string): string {
  const hit = spaces.find((space) => point[0] >= space.min[0] && point[0] <= space.max[0] && point[1] >= space.min[1] && point[1] <= space.max[1])
  return hit?.name || fallback
}

function device(
  id: string,
  kind: MepDevice['kind'],
  room: string,
  position: [number, number, number],
  inferred: boolean,
): MepDevice {
  const size: [number, number, number] =
    kind === 'switch' || kind === 'socket' ? [86, 20, 86] : kind === 'light' ? [300, 300, 80] : [40, 40, 40]
  const label = { switch: '开关', socket: '插座', light: '灯位', water: '给水', drain: '排水' }[kind]
  return { id, kind, name: `${label}_${room}_${id}`, room, position, size, inferred }
}

function pipe(
  id: string,
  kind: MepPipe['kind'],
  room: string,
  start: [number, number, number],
  end: [number, number, number],
  inferred: boolean,
): MepPipe {
  const label = { power: '强电', water: '给水', drain: '排水' }[kind]
  return { id, kind, name: `管_${label}_${room}_${id}`, room, start, end, inferred }
}

/** Use drawing points when present; otherwise infer a default layout and mark it. */
export function buildMepLayout(model: Record<string, unknown>): MepLayout | null {
  const spacesRaw = model.spaces && typeof model.spaces === 'object' ? (model.spaces as Record<string, Record<string, unknown>>) : {}
  const spaces = Object.entries(spacesRaw)
    .map(([id, space]) => spaceBox(id, space ?? {}))
    .filter((space): space is SpaceBox => Boolean(space))
  if (spaces.length === 0) return null

  const ceiling = Number((model.metadata as { ceiling_height?: unknown } | undefined)?.ceiling_height) || 2800
  const devices: Record<string, MepDevice> = {}
  const pending: string[] = []
  const mep = model.mep && typeof model.mep === 'object' ? (model.mep as Record<string, unknown>) : {}

  for (const [id, raw] of Object.entries(mep)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    if (id === 'devices' || id === 'pipes' || id === 'items' || id === 'summary' || id === 'pending_confirmation') continue
    const item = raw as Record<string, unknown>
    const position = Array.isArray(item.position) ? item.position : null
    if (!position || num(position[0]) == null || num(position[1]) == null) continue
    const kind = kindFromName(String(item.name || ''), String(item.domain || ''))
    if (!kind) continue
    const room = String(item.nearest_room || item.room || roomOf([Number(position[0]), Number(position[1])], spaces, '未分房间'))
    const z = kind === 'light' ? ceiling - 80 : kind === 'switch' ? 1300 : kind === 'socket' ? 300 : 200
    devices[id] = device(id, kind, room, [Number(position[0]), Number(position[1]), z], false)
  }

  for (const space of spaces) {
    const wet = /kitchen|bathroom|厨房|卫生间|主卫|次卫/.test(`${space.type} ${space.name}`)
    const has = (kind: MepDevice['kind']) => Object.values(devices).some((item) => item.room === space.name && item.kind === kind)
    const cx = (space.min[0] + space.max[0]) / 2
    const cy = (space.min[1] + space.max[1]) / 2
    if (!has('switch')) {
      const id = `switch_${space.id}`
      devices[id] = device(id, 'switch', space.name, [space.min[0] + 200, space.min[1] + 120, 1300], true)
      pending.push(`${space.name}开关为推定位置`)
    }
    if (!has('socket')) {
      const id = `socket_${space.id}`
      devices[id] = device(id, 'socket', space.name, [space.max[0] - 200, cy, 300], true)
      pending.push(`${space.name}插座为推定位置`)
    }
    if (!has('light')) {
      const id = `light_${space.id}`
      devices[id] = device(id, 'light', space.name, [cx, cy, ceiling - 80], true)
      pending.push(`${space.name}灯位为推定位置`)
    }
    if (wet && !has('water')) {
      const id = `water_${space.id}`
      devices[id] = device(id, 'water', space.name, [space.min[0] + 300, space.max[1] - 200, 400], true)
      pending.push(`${space.name}给水点为推定位置`)
    }
    if (wet && !has('drain')) {
      const id = `drain_${space.id}`
      devices[id] = device(id, 'drain', space.name, [cx, cy, 0], true)
      pending.push(`${space.name}排水点为推定位置`)
    }
  }

  const pipes: Record<string, MepPipe> = {}
  for (const space of spaces) {
    const inRoom = Object.values(devices).filter((item) => item.room === space.name)
    const sw = inRoom.find((item) => item.kind === 'switch')
    const light = inRoom.find((item) => item.kind === 'light')
    if (sw && light) {
      pipes[`power_${space.id}`] = pipe(
        `power_${space.id}`,
        'power',
        space.name,
        [sw.position[0], sw.position[1], ceiling - 40],
        [light.position[0], light.position[1], ceiling - 40],
        sw.inferred || light.inferred,
      )
    }
    const water = inRoom.find((item) => item.kind === 'water')
    const drain = inRoom.find((item) => item.kind === 'drain')
    if (water) {
      pipes[`water_${space.id}`] = pipe(
        `water_${space.id}`,
        'water',
        space.name,
        water.position,
        [water.position[0], water.position[1], Math.max(water.position[2] - 200, 0)],
        water.inferred,
      )
    }
    if (drain) {
      pipes[`drain_${space.id}`] = pipe(
        `drain_${space.id}`,
        'drain',
        space.name,
        drain.position,
        [drain.position[0] + 400, drain.position[1], 0],
        drain.inferred,
      )
    }
  }

  return { devices, pipes, pending_confirmation: pending }
}

export function pipeBox(pipe: MepPipe): { corner: [number, number, number]; width: number; depth: number; height: number } {
  const dx = Math.abs(pipe.end[0] - pipe.start[0])
  const dy = Math.abs(pipe.end[1] - pipe.start[1])
  const dz = Math.abs(pipe.end[2] - pipe.start[2])
  return {
    corner: [Math.min(pipe.start[0], pipe.end[0]), Math.min(pipe.start[1], pipe.end[1]), Math.min(pipe.start[2], pipe.end[2])],
    width: Math.max(dx, 40),
    depth: Math.max(dy, 40),
    height: Math.max(dz, 40),
  }
}
