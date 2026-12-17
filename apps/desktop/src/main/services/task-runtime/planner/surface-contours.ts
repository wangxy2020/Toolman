import { execFile, execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

export type SurfacePoint = [number, number]

export type SurfaceIssue = {
  code: string
  severity: 'blocker' | 'warning' | 'info'
  message: string
  [key: string]: unknown
}

export type FloorOutline = {
  space_id: string
  name: string
  polygon: SurfacePoint[]
  area_m2: number
  source: 'wall_enclosed' | 'shared_region_split' | 'footprint_minus_walls'
  unbacked_edge_count: number
}

export type CeilingOutline = {
  ceiling_id: string
  kind: string
  space_id: string | null
  name: string
  polygon: SurfacePoint[]
  bottom_mm: number
  top_mm: number
}

export type SurfaceContours = {
  status: 'ok'
  floors: FloorOutline[]
  ceilings: CeilingOutline[]
  issues: SurfaceIssue[]
}

let cachedPython: string | null = null

/** Prefer python3, then python, so Windows runners without a python3 shim still work. */
export function resolvePythonExecutable(): string {
  if (cachedPython) return cachedPython
  const candidates = process.platform === 'win32' ? ['python3', 'python'] : ['python3', 'python']
  for (const candidate of candidates) {
    try {
      execFileSync(candidate, ['-c', 'import sys'], { stdio: 'ignore', timeout: 5_000 })
      cachedPython = candidate
      return candidate
    } catch {
      // Try the next interpreter name.
    }
  }
  cachedPython = process.platform === 'win32' ? 'python' : 'python3'
  return cachedPython
}

function pythonEnv(): NodeJS.ProcessEnv {
  return { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' }
}

export function resolvePlannerScriptPath(fileName: string): string {
  const candidates = [
    join(__dirname, fileName),
    join(__dirname, '..', '..', 'src', 'main', 'services', 'task-runtime', 'planner', fileName),
    join(__dirname, '..', '..', '..', '..', '..', 'apps', 'desktop', 'src', 'main', 'services', 'task-runtime', 'planner', fileName),
  ]
  const found = candidates.find((candidate) => existsSync(candidate))
  if (!found) throw new Error(`${fileName} not found (searched: ${candidates.join(', ')})`)
  return found
}

/**
 * Floors are the regions walls and door centrelines close off; ceilings take
 * their outline from ceiling_zones or the floor of the space they sit in.
 * Returns an error string when python3/shapely is unavailable so callers can
 * fall back and say so.
 */
function contourInput(model: Record<string, unknown>, previewSvgPath?: string): string {
  return JSON.stringify({
    walls: model.walls ?? {},
    openings: model.openings ?? {},
    spaces: model.spaces ?? {},
    ceiling_zones: model.ceiling_zones ?? {},
    metadata: model.metadata ?? {},
    ...(previewSvgPath ? { preview_svg_path: previewSvgPath } : {}),
  })
}

function readContours(stdout: string): SurfaceContours | { status: 'error'; message: string } {
  const parsed = JSON.parse(stdout) as SurfaceContours
  if (parsed?.status !== 'ok' || !Array.isArray(parsed.floors)) {
    return { status: 'error', message: '轮廓脚本返回格式不正确' }
  }
  return parsed
}

function contourError(error: unknown): { status: 'error'; message: string } {
  const err = error as { stderr?: string; message?: string }
  return { status: 'error', message: (err.stderr || err.message || String(error)).slice(-1200) }
}

export function computeSurfaceContours(
  model: Record<string, unknown>,
  options?: { previewSvgPath?: string },
): SurfaceContours | { status: 'error'; message: string } {
  try {
    const stdout = execFileSync(resolvePythonExecutable(), [resolvePlannerScriptPath('surface-contours.py')], {
      input: contourInput(model, options?.previewSvgPath),
      encoding: 'utf8',
      env: pythonEnv(),
      maxBuffer: 16 * 1024 * 1024,
      timeout: 60_000,
    })
    return readContours(stdout)
  } catch (error) {
    return contourError(error)
  }
}

/** Same contour pass, without blocking the Electron main thread. */
export function computeSurfaceContoursAsync(
  model: Record<string, unknown>,
  options?: { previewSvgPath?: string },
): Promise<SurfaceContours | { status: 'error'; message: string }> {
  const input = contourInput(model, options?.previewSvgPath)
  return new Promise((resolve) => {
    const child = execFile(
      resolvePythonExecutable(),
      [resolvePlannerScriptPath('surface-contours.py')],
      { encoding: 'utf8', env: pythonEnv(), maxBuffer: 16 * 1024 * 1024, timeout: 15_000 },
      (error, stdout) => {
        if (error) {
          resolve(contourError(error))
          return
        }
        try {
          resolve(readContours(String(stdout)))
        } catch (parseError) {
          resolve(contourError(parseError))
        }
      },
    )
    child.stdin?.end(input)
  })
}
