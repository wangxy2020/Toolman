/**
 * Floorplan helpers used by the SketchUp agent tools: parse source / bash command,
 * wall-contour floors and ceiling zones.
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import type { TaskPlan, TaskPlanStep } from '@toolman/shared'

import { readComposedDesignModel } from '../design-model-files.js'
import { PARSE_JSON_PATH, PARSE_REPORT_PATH } from '../floorplan-artifacts.js'
import { findFloorplanRelativePathForTask } from './plan-repair-sketchup-floorplan-paths.js'
import { resolveTaskToolWorkingDirectory } from '../task-workspace.service'
import { stringifyToolArgs } from './plan-repair-tools-builders.js'
import { computeSurfaceContours, type SurfaceIssue } from './surface-contours.js'

export {
  findFloorplanRelativePathForTask,
  resolveFloorplanParseSource,
} from './plan-repair-sketchup-floorplan-paths.js'

type TaskPlanContext = Pick<
  import('@toolman/shared').AgentTask,
  'id' | 'assistantId' | 'workspaceId' | 'workspaceRoot' | 'metadata'
> & {
  goal?: string
  title?: string
}

function designModelPathForTask(task?: TaskPlanContext): string | null {
  if (!task) return null
  const roots = new Set<string>()
  try {
    const wd = resolveTaskToolWorkingDirectory(task)
    if (wd?.trim()) roots.add(wd.trim())
  } catch {
    // ignore
  }
  const resolved =
    typeof task.metadata?.resolvedWorkingDirectory === 'string'
      ? task.metadata.resolvedWorkingDirectory.trim()
      : ''
  if (resolved) roots.add(resolved)
  if (task.workspaceRoot?.trim()) roots.add(task.workspaceRoot.trim())
  for (const root of roots) {
    if (!root) continue
    const path = join(root, 'design_model.json')
    if (existsSync(path)) return path
  }
  return null
}

const PARSE_REPORT_MD = PARSE_REPORT_PATH
const PARSE_REPORT_JSON = PARSE_JSON_PATH
/**
 * Floorplan recognition → confirmable report.
 * Prefers DWG/DXF vector parse; falls back to image/hand-drawn inventory + OCR.
 * Never treats coarse import_source_pipeline as recognition.
 * Full inventory: walls, rooms, furniture (name/size/pos), door geom, MEP layers.
 */
function resolveFloorplanVectorParseScriptPath(): string {
  const candidates = [
    join(__dirname, 'floorplan-vector-parse.py'),
    join(__dirname, '..', '..', 'src', 'main', 'services', 'task-runtime', 'planner', 'floorplan-vector-parse.py'),
    join(
      __dirname,
      '..',
      '..',
      '..',
      '..',
      '..',
      'apps',
      'desktop',
      'src',
      'main',
      'services',
      'task-runtime',
      'planner',
      'floorplan-vector-parse.py',
    ),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  throw new Error(
    `floorplan-vector-parse.py not found (searched: ${candidates.join(', ')})`,
  )
}

export function requestedFloorplanSourceForTask(task?: TaskPlanContext): string {
  const named = findFloorplanRelativePathForTask(task)
  if (named) return named
  return `${task?.goal ?? ''} ${task?.title ?? ''}`.trim()
}

/** Quote one bash word. Single quotes keep `$()`, backticks, and `$VAR` literal. */
export function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

export function floorplanParseBashCommand(
  reportMd = PARSE_REPORT_MD,
  reportJson = PARSE_REPORT_JSON,
  requestedSource = '',
  planScope: { region?: string; focus?: string } = {},
): string {
  const scriptPath = resolveFloorplanVectorParseScriptPath()
  const script = readFileSync(scriptPath, 'utf8')
  const marker = '# === TOOLMAN_OUT_PATHS ==='
  if (!script.includes(marker)) {
    throw new Error('floorplan-vector-parse.py missing TOOLMAN_OUT_PATHS marker')
  }
  return [
    `TOOLMAN_SCRIPT_DIR=${shellSingleQuote(dirname(scriptPath))}`,
    `OUT_MD=${shellSingleQuote(reportMd)}`,
    `OUT_JSON=${shellSingleQuote(reportJson)}`,
    `REQUESTED_SOURCE=${shellSingleQuote(requestedSource)}`,
    ...(planScope.region ? [`PLAN_REGION=${shellSingleQuote(planScope.region)}`] : []),
    ...(planScope.focus ? [`PLAN_FOCUS=${shellSingleQuote(planScope.focus)}`] : []),
    `python3 ${shellSingleQuote(scriptPath)}`,
  ].join(' ')
}

export function planHasSketchUpPhaseMarkers(plan: TaskPlan): boolean {
  const titles = plan.steps.map((step) => step.title)
  return titles.some((title) => /P1\s*桥接|阶段\s*1|su_phases/i.test(title))
}



/**
 * Ensure trunk import extract/review steps carry import_id when a prior step produced one,
 * or when args already have a usable import_id-like field.
 */


type FloorPoint = { x: number; y: number }

const FLOOR_POINT_TOLERANCE_MM = 1

function readFootprintPoints(footprint: unknown): FloorPoint[] | null {
  if (!Array.isArray(footprint) || footprint.length < 3) return null
  const points: FloorPoint[] = []
  for (const point of footprint) {
    if (!Array.isArray(point) || point.length < 2) return null
    const x = Number(point[0])
    const y = Number(point[1])
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null
    points.push({ x, y })
  }
  return points
}

function sameFloorPoint(a: FloorPoint, b: FloorPoint): boolean {
  return Math.hypot(a.x - b.x, a.y - b.y) <= FLOOR_POINT_TOLERANCE_MM
}

function crossFloor(a: FloorPoint, b: FloorPoint, c: FloorPoint): number {
  return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x)
}

function cleanFootprint(points: FloorPoint[]): FloorPoint[] {
  const cleaned: FloorPoint[] = []
  for (const point of points) {
    const prev = cleaned[cleaned.length - 1]
    if (prev && sameFloorPoint(prev, point)) continue
    cleaned.push(point)
  }
  if (cleaned.length > 1 && sameFloorPoint(cleaned[0]!, cleaned[cleaned.length - 1]!)) {
    cleaned.pop()
  }
  const withoutCollinear: FloorPoint[] = []
  for (let i = 0; i < cleaned.length; i += 1) {
    const prev = cleaned[(i - 1 + cleaned.length) % cleaned.length]!
    const curr = cleaned[i]!
    const next = cleaned[(i + 1) % cleaned.length]!
    if (Math.abs(crossFloor(prev, curr, next)) <= FLOOR_POINT_TOLERANCE_MM) continue
    withoutCollinear.push(curr)
  }
  return withoutCollinear.length >= 3 ? withoutCollinear : cleaned
}

function footprintArea(points: FloorPoint[]): number {
  let sum = 0
  for (let i = 0; i < points.length; i += 1) {
    const a = points[i]!
    const b = points[(i + 1) % points.length]!
    sum += a.x * b.y - b.x * a.y
  }
  return Math.abs(sum) / 2
}

function floorContourSteps(label: string, points: FloorPoint[], thickness: number, spaceId: string): TaskPlanStep[] {
  return [
    {
      kind: 'tool',
      title: `绘制地面 ${label} 轮廓`,
      description: `用直线沿墙内轮廓画闭合线，门和落地洞口也停在墙内表面，标高 0。`,
      tool: {
        toolName: 'mcp__sketchup-mcp-server__create_line',
        argsJson: stringifyToolArgs({
          points: points.map((point) => [point.x, point.y, 0]),
          closed: true,
          layer: 'Floors',
          name: `地面_${label}`,
          toolman_floor_id: spaceId,
          toolman_space_id: spaceId,
        }),
      },
    },
    {
      kind: 'tool',
      title: `拉伸地面 ${label}`,
      description: `把刚画好的轮廓向下拉伸 ${thickness} mm，顶面留在 0。`,
      tool: {
        toolName: 'mcp__sketchup-mcp-server__push_pull',
        argsJson: stringifyToolArgs({
          entity_ids: ['__RESOLVE__'],
          distance: thickness,
        }),
      },
    },
  ]
}

type FloorEndCut = {
  left: FloorPoint
  right: FloorPoint
}

type FloorWall = {
  id: string
  ax: number
  ay: number
  bx: number
  by: number
  thickness: number
  alignment: string
  startCut?: FloorEndCut
  endCut?: FloorEndCut
}

function floorDesignModel(projectPath: string, task?: TaskPlanContext): Record<string, unknown> | null {
  const direct = readComposedDesignModel(join(projectPath, 'design_model.json'))
  if (direct?.walls && typeof direct.walls === 'object' && Object.keys(direct.walls as object).length > 0) {
    return direct
  }
  const alt = designModelPathForTask(task)
  if (alt) return readComposedDesignModel(alt) ?? direct
  return direct
}

function readFloorWalls(model: Record<string, unknown> | null): FloorWall[] {
  const walls = model?.walls
  if (!walls || typeof walls !== 'object') return []
  const out: FloorWall[] = []
  for (const [id, raw] of Object.entries(walls as Record<string, unknown>)) {
    if (!raw || typeof raw !== 'object') continue
    const wall = raw as { path?: unknown; thickness?: unknown; alignment?: unknown; end_cuts?: unknown }
    if (!Array.isArray(wall.path) || wall.path.length < 2) continue
    const start = wall.path[0]
    const end = wall.path[wall.path.length - 1]
    if (!Array.isArray(start) || !Array.isArray(end)) continue
    const ax = Number(start[0])
    const ay = Number(start[1])
    const bx = Number(end[0])
    const by = Number(end[1])
    const thickness = Number(wall.thickness)
    if (![ax, ay, bx, by, thickness].every(Number.isFinite) || thickness <= 0) continue
    if (Math.hypot(bx - ax, by - ay) < 1) continue
    const cuts = readFloorEndCuts(wall.end_cuts)
    out.push({
      id,
      ax,
      ay,
      bx,
      by,
      thickness,
      alignment: typeof wall.alignment === 'string' ? wall.alignment : 'center',
      startCut: cuts.start,
      endCut: cuts.end,
    })
  }
  return out
}

function readFloorEndCutPoint(value: unknown): FloorPoint | null {
  if (!Array.isArray(value) || value.length < 2) return null
  const x = Number(value[0])
  const y = Number(value[1])
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null
  return { x, y }
}

function readFloorEndCuts(raw: unknown): { start?: FloorEndCut; end?: FloorEndCut } {
  if (!raw || typeof raw !== 'object') return {}
  const cuts = raw as { start?: unknown; end?: unknown }
  const read = (value: unknown): FloorEndCut | undefined => {
    if (!Array.isArray(value) || value.length < 2) return undefined
    const left = readFloorEndCutPoint(value[0])
    const right = readFloorEndCutPoint(value[1])
    if (!left || !right) return undefined
    return { left, right }
  }
  return { start: read(cuts.start), end: read(cuts.end) }
}

function obliqueEndAt(wall: FloorWall, point: FloorPoint): FloorEndCut | null {
  const dx = wall.bx - wall.ax
  const dy = wall.by - wall.ay
  const length = Math.hypot(dx, dy)
  if (length < 1) return null
  const t = ((point.x - wall.ax) * dx + (point.y - wall.ay) * dy) / length
  const slack = wall.thickness
  if (wall.startCut && t <= 2 && t >= -slack) return wall.startCut
  if (wall.endCut && t >= length - 2 && t <= length + slack) return wall.endCut
  return null
}

function roomSideEndCorner(wall: FloorWall, cut: FloorEndCut, polygon: FloorPoint[]): FloorPoint {
  const normal = wallInteriorNormal(wall, polygon)
  const length = Math.hypot(wall.bx - wall.ax, wall.by - wall.ay) || 1
  const left = { x: -(wall.by - wall.ay) / length, y: (wall.bx - wall.ax) / length }
  if (left.x * normal.x + left.y * normal.y >= 0) return cut.left
  return cut.right
}

function obliqueFloorPoint(
  wall: FloorWall,
  center: FloorPoint,
  polygon: FloorPoint[],
  onCenterline: boolean,
): FloorPoint | null {
  const cut = obliqueEndAt(wall, center)
  if (!cut) return null
  if (!onCenterline) return roomSideEndCorner(wall, cut, polygon)
  return lineIntersection({ x: wall.ax, y: wall.ay }, { x: wall.bx, y: wall.by }, cut.left, cut.right)
}

function signedFloorArea(points: FloorPoint[]): number {
  let sum = 0
  for (let i = 0; i < points.length; i += 1) {
    const a = points[i]!
    const b = points[(i + 1) % points.length]!
    sum += a.x * b.y - b.x * a.y
  }
  return sum / 2
}

function pointInFloorPolygon(point: FloorPoint, polygon: FloorPoint[]): boolean {
  let inside = false
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i, i += 1) {
    const a = polygon[i]!
    const b = polygon[j]!
    const crosses =
      a.y > point.y !== b.y > point.y &&
      point.x < ((b.x - a.x) * (point.y - a.y)) / (b.y - a.y || 1e-9) + a.x
    if (crosses) inside = !inside
  }
  return inside
}

function distanceToSegment(point: FloorPoint, wall: FloorWall): number {
  const dx = wall.bx - wall.ax
  const dy = wall.by - wall.ay
  const length2 = dx * dx + dy * dy
  const t = Math.max(0, Math.min(1, ((point.x - wall.ax) * dx + (point.y - wall.ay) * dy) / length2))
  return Math.hypot(point.x - (wall.ax + dx * t), point.y - (wall.ay + dy * t))
}

function matchFloorWall(a: FloorPoint, b: FloorPoint, walls: FloorWall[]): FloorWall | null {
  const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }
  const edgeLen = Math.hypot(b.x - a.x, b.y - a.y)
  if (edgeLen < 1) return null
  const ex = (b.x - a.x) / edgeLen
  const ey = (b.y - a.y) / edgeLen
  let best: FloorWall | null = null
  let bestDist = Infinity
  for (const wall of walls) {
    const wallLen = Math.hypot(wall.bx - wall.ax, wall.by - wall.ay)
    const parallel = Math.abs(ex * ((wall.bx - wall.ax) / wallLen) + ey * ((wall.by - wall.ay) / wallLen))
    if (parallel < 0.98) continue
    const dist = distanceToSegment(mid, wall)
    if (dist > wall.thickness / 2 + 120) continue
    if (dist < bestDist) {
      best = wall
      bestDist = dist
    }
  }
  return best
}

function innerFaceDistance(wall: FloorWall): number {
  if (wall.alignment === 'inner') return 0
  if (wall.alignment === 'outer') return wall.thickness
  return wall.thickness / 2
}

function edgeInteriorNormal(a: FloorPoint, b: FloorPoint, polygon: FloorPoint[]): FloorPoint {
  const length = Math.hypot(b.x - a.x, b.y - a.y) || 1
  const left = { x: -(b.y - a.y) / length, y: (b.x - a.x) / length }
  const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }
  const probe = { x: mid.x + left.x * 8, y: mid.y + left.y * 8 }
  if (pointInFloorPolygon(probe, polygon)) return left
  return { x: -left.x, y: -left.y }
}

function pointOnEdge(a: FloorPoint, b: FloorPoint, t: number): FloorPoint {
  const length = Math.hypot(b.x - a.x, b.y - a.y) || 1
  return { x: a.x + ((b.x - a.x) * t) / length, y: a.y + ((b.y - a.y) * t) / length }
}

function offsetPoint(point: FloorPoint, normal: FloorPoint, distance: number): FloorPoint {
  return { x: point.x + normal.x * distance, y: point.y + normal.y * distance }
}

function projectToWallCenter(point: FloorPoint, wall: FloorWall): FloorPoint {
  const dx = wall.bx - wall.ax
  const dy = wall.by - wall.ay
  const length2 = dx * dx + dy * dy
  const t = length2 === 0 ? 0 : ((point.x - wall.ax) * dx + (point.y - wall.ay) * dy) / length2
  return { x: wall.ax + dx * t, y: wall.ay + dy * t }
}

function wallInteriorNormal(wall: FloorWall, polygon: FloorPoint[]): FloorPoint {
  const length = Math.hypot(wall.bx - wall.ax, wall.by - wall.ay) || 1
  const left = { x: -(wall.by - wall.ay) / length, y: (wall.bx - wall.ax) / length }
  const mid = { x: (wall.ax + wall.bx) / 2, y: (wall.ay + wall.by) / 2 }
  const center = polygon.reduce(
    (sum, point) => ({ x: sum.x + point.x, y: sum.y + point.y }),
    { x: 0, y: 0 },
  )
  const toRoom = {
    x: center.x / polygon.length - mid.x,
    y: center.y / polygon.length - mid.y,
  }
  if (left.x * toRoom.x + left.y * toRoom.y >= 0) return left
  return { x: -left.x, y: -left.y }
}

function lineIntersection(
  a: FloorPoint,
  b: FloorPoint,
  c: FloorPoint,
  d: FloorPoint,
): FloorPoint | null {
  const dx1 = b.x - a.x
  const dy1 = b.y - a.y
  const dx2 = d.x - c.x
  const dy2 = d.y - c.y
  const det = dx1 * dy2 - dy1 * dx2
  if (Math.abs(det) < 1e-6) return null
  const t = ((c.x - a.x) * dy2 - (c.y - a.y) * dx2) / det
  return { x: a.x + dx1 * t, y: a.y + dy1 * t }
}

function pointOnLine(point: FloorPoint, a: FloorPoint, b: FloorPoint): boolean {
  const length = Math.hypot(b.x - a.x, b.y - a.y)
  if (length < 1) return sameFloorPoint(point, a)
  const cross = Math.abs((b.x - a.x) * (point.y - a.y) - (b.y - a.y) * (point.x - a.x)) / length
  return cross <= 2
}

function pointOnSegment(point: FloorPoint, a: FloorPoint, b: FloorPoint): boolean {
  if (!pointOnLine(point, a, b)) return false
  const length = Math.hypot(b.x - a.x, b.y - a.y)
  if (length < 1) return sameFloorPoint(point, a)
  const dot = (point.x - a.x) * (b.x - a.x) + (point.y - a.y) * (b.y - a.y)
  return dot >= -2 && dot <= length * length + 2
}

function trimChainsToNeighborEnds(chains: FloorPoint[][]): void {
  for (let i = 0; i < chains.length; i += 1) {
    const chain = chains[i]!
    const next = chains[(i + 1) % chains.length]!
    const end = chain[chain.length - 1]!
    const prev = chain[chain.length - 2] ?? chain[0]!
    const nextStart = next[0]!
    const nextSecond = next[1] ?? nextStart
    if (
      !sameFloorPoint(end, nextStart) &&
      Math.hypot(end.x - nextStart.x, end.y - nextStart.y) <= 800 &&
      pointOnSegment(nextStart, prev, end)
    ) {
      chain[chain.length - 1] = nextStart
    }
    const trimmedEnd = chain[chain.length - 1]!
    if (
      !sameFloorPoint(trimmedEnd, nextStart) &&
      Math.hypot(trimmedEnd.x - nextStart.x, trimmedEnd.y - nextStart.y) <= 800 &&
      pointOnLine(trimmedEnd, nextStart, nextSecond)
    ) {
      next[0] = trimmedEnd
    }
  }
}

function innerContourWithDoorCenters(
  footprint: FloorPoint[],
  walls: FloorWall[],
): FloorPoint[] {
  if (walls.length === 0 || footprint.length < 3) return footprint
  const chains: FloorPoint[][] = []
  for (let i = 0; i < footprint.length; i += 1) {
    const a = footprint[i]!
    const b = footprint[(i + 1) % footprint.length]!
    const wall = matchFloorWall(a, b, walls)
    const edgeLen = Math.hypot(b.x - a.x, b.y - a.y)
    if (!wall && edgeLen <= 800) {
      const prevA = footprint[(i - 1 + footprint.length) % footprint.length]!
      const nextB = footprint[(i + 2) % footprint.length]!
      if (matchFloorWall(prevA, a, walls) && matchFloorWall(b, nextB, walls)) continue
    }
    const normal = wall ? wallInteriorNormal(wall, footprint) : edgeInteriorNormal(a, b, footprint)
    const inset = wall ? innerFaceDistance(wall) : 0
    const marks = [0, edgeLen]
    const chain: FloorPoint[] = []
    for (let m = 0; m < marks.length - 1; m += 1) {
      const t0 = marks[m]!
      const t1 = marks[m + 1]!
      if (t1 - t0 < 0.5) continue
      const distance = wall ? inset : 0
      const base0 = wall ? projectToWallCenter(pointOnEdge(a, b, t0), wall) : pointOnEdge(a, b, t0)
      const base1 = wall ? projectToWallCenter(pointOnEdge(a, b, t1), wall) : pointOnEdge(a, b, t1)
      const p0 =
        (wall && obliqueFloorPoint(wall, base0, footprint, false)) || offsetPoint(base0, normal, distance)
      const p1 =
        (wall && obliqueFloorPoint(wall, base1, footprint, false)) || offsetPoint(base1, normal, distance)
      if (chain.length > 0 && !sameFloorPoint(chain[chain.length - 1]!, p0)) chain.push(p0)
      else if (chain.length === 0) chain.push(p0)
      if (!sameFloorPoint(chain[chain.length - 1]!, p1)) chain.push(p1)
    }
    if (chain.length >= 2 && chain.some((point) => !sameFloorPoint(point, chain[0]!))) chains.push(chain)
  }
  if (chains.length < 3) return footprint
  trimChainsToNeighborEnds(chains)

  const corners: Array<FloorPoint | null> = chains.map((chain, i) => {
    const next = chains[(i + 1) % chains.length]!
    const end = chain[chain.length - 1]!
    const prevPoint = chain[chain.length - 2] ?? chain[0]!
    const nextStart = next[0]!
    const nextSecond = next[1] ?? nextStart
    const hit = lineIntersection(prevPoint, end, nextStart, nextSecond)
    if (hit && Math.hypot(hit.x - end.x, hit.y - end.y) <= 800) return hit
    return null
  })
  const joined: FloorPoint[] = []
  for (let i = 0; i < chains.length; i += 1) {
    const chain = chains[i]!
    const startCorner = corners[(i - 1 + chains.length) % chains.length]
    const endCorner = corners[i]
    const startPoint = startCorner ?? chain[0]!
    if (joined.length === 0 || !sameFloorPoint(joined[joined.length - 1]!, startPoint)) {
      joined.push(startPoint)
    }
    if (!startCorner && !sameFloorPoint(startPoint, chain[0]!)) joined.push(chain[0]!)
    for (let k = 1; k < chain.length - 1; k += 1) {
      const point = chain[k]!
      if (!sameFloorPoint(joined[joined.length - 1]!, point)) joined.push(point)
    }
    const endPoint = endCorner ?? chain[chain.length - 1]!
    if (!sameFloorPoint(joined[joined.length - 1]!, endPoint)) joined.push(endPoint)
  }
  if (joined.length > 1 && sameFloorPoint(joined[0]!, joined[joined.length - 1]!)) joined.pop()
  const cleaned = cleanFootprint(joined)
  if (cleaned.length < 3 || footprintArea(cleaned) < 1000) return footprint
  if (Math.abs(signedFloorArea(cleaned)) < 1) return footprint
  return cleaned
}

type WallContourFloorPlan = {
  steps: TaskPlanStep[]
  issues: SurfaceIssue[]
  wallEnclosedCount: number
  fallbackCount: number
  contourError?: string
}

export function planWallContourFloors(
  projectPath: string,
  thickness: number,
  task?: TaskPlanContext,
): WallContourFloorPlan {
  const model = floorDesignModel(projectPath, task)
  const walls = readFloorWalls(model)
  const spaces =
    model?.spaces && typeof model.spaces === 'object'
      ? (model.spaces as Record<string, unknown>)
      : {}
  const contours = model && walls.length > 0 ? computeSurfaceContours(model) : null
  const scripted =
    contours?.status === 'ok' ? contours.floors.filter((floor) => floor.source !== 'footprint_minus_walls') : []
  const scriptedSpaces = new Set(scripted.map((floor) => floor.space_id))
  const steps: TaskPlanStep[] = [
    {
      kind: 'tool',
      title: '查找已有地面',
      description: '查找 Floors 图层上已有的地面，避免和新轮廓叠在一起。',
      tool: {
        toolName: 'mcp__sketchup-mcp-server__query_entities',
        argsJson: stringifyToolArgs({
          // Name match (not only Floors layer): after organize, husks may sit on Layer0
          // or nested under assembly groups and still stack on the next rebuild.
          entity_type: 'group',
          name_contains: '地面_',
          recursive: true,
          include_components: true,
          limit: 2000,
        }),
      },
    },
    {
      kind: 'tool',
      title: '删除已有地面',
      description: '删除已有地面，再沿墙内轮廓重画，门洞处延伸到墙中心线。',
      tool: {
        toolName: 'mcp__sketchup-mcp-server__delete_entity',
        argsJson: stringifyToolArgs({
          entity_ids: ['__RESOLVE__'],
        }),
      },
    },
  ]
  for (const floor of scripted) {
    const points = cleanFootprint(floor.polygon.map(([x, y]) => ({ x, y })))
    if (points.length >= 3) steps.push(...floorContourSteps(floor.name, points, thickness, floor.space_id))
  }
  let fallbackCount = 0
  for (const [spaceId, raw] of Object.entries(spaces)) {
    if (!raw || typeof raw !== 'object' || scriptedSpaces.has(spaceId)) continue
    const space = raw as { name?: unknown; footprint?: unknown }
    const points = readFootprintPoints(space.footprint)
    if (!points) continue
    const cleaned = innerContourWithDoorCenters(cleanFootprint(points), walls)
    if (cleaned.length < 3) continue
    const label = typeof space.name === 'string' && space.name.trim() ? space.name.trim() : spaceId
    steps.push(...floorContourSteps(label, cleaned, thickness, spaceId))
    fallbackCount += 1
  }
  return {
    steps,
    issues: contours?.status === 'ok' ? contours.issues.filter((issue) => !issue.code.startsWith('ceiling_')) : [],
    wallEnclosedCount: scripted.length,
    fallbackCount,
    ...(contours?.status === 'error' ? { contourError: contours.message } : {}),
  }
}

const CEILING_LAYER = 'Ceilings'

/**
 * Each room ceiling follows the wall inner faces (also across doorways, unlike
 * the floor), is 8 mm thick, and sits on the wall top: the outline is drawn at
 * the wall height and pushed down 8 mm.
 */
export function planCeilingZones(projectPath: string, task?: TaskPlanContext): {
  steps: TaskPlanStep[]
  issues: SurfaceIssue[]
  ceilingCount: number
  contourError?: string
} {
  const model = floorDesignModel(projectPath, task)
  const contours = model ? computeSurfaceContours(model) : null
  const ceilings = contours?.status === 'ok' ? contours.ceilings : []
  const steps: TaskPlanStep[] = [
    {
      kind: 'tool',
      title: '查找已有吊顶',
      tool: {
        toolName: 'mcp__sketchup-mcp-server__query_entities',
        argsJson: stringifyToolArgs({
          entity_type: 'group',
          layer: CEILING_LAYER,
          recursive: true,
          include_components: true,
          limit: 2000,
        }),
      },
    },
    {
      kind: 'tool',
      title: '删除已有吊顶',
      tool: {
        toolName: 'mcp__sketchup-mcp-server__delete_entity',
        argsJson: stringifyToolArgs({ entity_ids: ['__RESOLVE__'] }),
      },
    },
  ]
  for (const ceiling of ceilings) {
    const label = `${ceiling.name}_${ceiling.ceiling_id}`
    steps.push(
      {
        kind: 'tool',
        title: `绘制吊顶 ${label} 轮廓`,
        tool: {
          toolName: 'mcp__sketchup-mcp-server__create_line',
          argsJson: stringifyToolArgs({
            points: ceiling.polygon.map(([x, y]) => [x, y, ceiling.top_mm]),
            closed: true,
            layer: CEILING_LAYER,
            name: `吊顶_${label}`,
            toolman_ceiling_id: ceiling.ceiling_id,
            ...(ceiling.space_id ? { toolman_space_id: ceiling.space_id } : {}),
          }),
        },
      },
      {
        kind: 'tool',
        title: `拉伸吊顶 ${label}`,
        description: `从墙顶 ${ceiling.top_mm} mm 向下拉 8 mm，轮廓沿墙内表面。`,
        tool: {
          toolName: 'mcp__sketchup-mcp-server__push_pull',
          argsJson: stringifyToolArgs({ entity_ids: ['__RESOLVE__'], distance: ceiling.top_mm - ceiling.bottom_mm }),
        },
      },
    )
  }
  return {
    steps,
    issues: contours?.status === 'ok' ? contours.issues.filter((issue) => issue.code.startsWith('ceiling_')) : [],
    ceilingCount: ceilings.length,
    ...(contours?.status === 'error' ? { contourError: contours.message } : {}),
  }
}
