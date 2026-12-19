/**
 * Floorplan drawing discovery — walk workspace roots for DWG/DXF/PDF/images.
 * Extracted from plan-repair-sketchup for SRP (pure filesystem helpers).
 */
import { existsSync, readdirSync, statSync } from 'node:fs'
import { extname, join, relative } from 'node:path'

import { resolveTaskToolWorkingDirectory } from '../task-workspace.service'

type TaskPlanContext = Pick<
  import('@toolman/shared').AgentTask,
  'id' | 'assistantId' | 'workspaceId' | 'workspaceRoot' | 'metadata'
> & {
  goal?: string
  title?: string
}

const FLOORPLAN_EXTS = new Set([
  '.dwg',
  '.dxf',
  '.pdf',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.tif',
  '.tiff',
  '.bmp',
])

const SKIP_FLOORPLAN_DIRS = new Set([
  'node_modules',
  '__pycache__',
  '.git',
  '.agents',
  '.claude',
  '.cursor',
  'vendor',
  'skills',
  'su_phases',
])

const CAD_EXTS = new Set(['.dwg', '.dxf'])

function walkFloorplanFiles(
  root: string,
  options?: { maxFiles?: number; cadOnly?: boolean },
): string[] {
  const maxFiles = options?.maxFiles ?? 80
  const cadOnly = options?.cadOnly === true
  const found: string[] = []
  // BFS so project-root drawings beat deep skill/image trees.
  const queue = [root]
  let head = 0
  while (head < queue.length && found.length < maxFiles) {
    const dir = queue[head++]!
    let entries: string[]
    try {
      entries = readdirSync(dir)
    } catch {
      continue
    }
    // Prefer files in this directory before descending.
    const dirs: string[] = []
    for (const name of entries) {
      if (name.startsWith('.') || SKIP_FLOORPLAN_DIRS.has(name)) continue
      const full = join(dir, name)
      let isDir = false
      try {
        isDir = statSync(full).isDirectory()
      } catch {
        continue
      }
      if (isDir) {
        dirs.push(full)
        continue
      }
      const ext = extname(name).toLowerCase()
      if (isGeneratedFloorplanArtifact(name)) continue
      if (cadOnly ? CAD_EXTS.has(ext) : FLOORPLAN_EXTS.has(ext)) {
        found.push(full)
      }
    }
    for (const child of dirs) queue.push(child)
  }
  return found
}

function rankFloorplanPath(path: string): number {
  const ext = extname(path).toLowerCase()
  const base = path.split(/[/\\]/).pop() ?? path
  // Prefer real project drawings over skill samples / nested import copies.
  if (/imports[/\\].*[/\\]source[/\\]/i.test(path)) return CAD_EXTS.has(ext) ? 1 : 5
  if (CAD_EXTS.has(ext)) return 0
  if (ext === '.pdf') return 2
  if (/PLY|floor\s*plan|户型|平面/i.test(base)) return 3
  return 4
}

/** Drawing name written in the user message, including names that contain spaces. */
function requestedFloorplanHintFromText(text: string | undefined): string {
  const raw = text ?? ''
  const extMatch = raw.match(/\.(?:dwg|dxf|pdf|png|jpe?g|webp|tiff?|bmp)\b/i)
  if (!extMatch || extMatch.index == null) return ''
  const extAt = extMatch.index
  let start = extAt
  while (start > 0 && /[A-Za-z0-9._\- \u4e00-\u9fff]/.test(raw[start - 1]!)) start -= 1
  return `${raw.slice(start, extAt).trim()}${extMatch[0]}`.trim()
}

function messageAsksForRaster(text: string): boolean {
  return /图片|扫描|手绘|草图|\.png|\.jpe?g|\.webp/i.test(text)
}

/** Captures and previews written by modeling are not the drawing. */
function isGeneratedFloorplanArtifact(path: string): boolean {
  const base = path.split(/[/\\]/).pop() ?? path
  return /^(?:final_floorplan_|model_capture)|snapshot|wall_overlay|surface_preview/i.test(base)
}

function projectDrawings(workspaceRoot: string): string[] {
  return walkFloorplanFiles(workspaceRoot, { maxFiles: 80 }).filter(
    (absolute) => !/imports[/\\].*[/\\]source[/\\]/i.test(absolute),
  )
}

function relativeDrawing(workspaceRoot: string, absolute: string): string {
  return relative(workspaceRoot, absolute).split('\\').join('/') || absolute
}

/** Longest drawing stem written in the message. "floor plan3" must beat a CAD stem "floor plan". */
function findDrawingMentionedInText(workspaceRoot: string, text: string): string | null {
  const haystack = text.toLowerCase()
  if (!haystack.trim()) return null
  const ranked = projectDrawings(workspaceRoot)
    .map((absolute) => {
      const rel = relativeDrawing(workspaceRoot, absolute)
      const file = rel.split('/').pop() ?? rel
      const stem = file.replace(/\.[^.]+$/, '').toLowerCase()
      return { rel, stem, absolute }
    })
    .filter((item) => item.stem.length >= 4 && haystack.includes(item.stem))
    .sort((left, right) => right.stem.length - left.stem.length || left.rel.localeCompare(right.rel))
  return ranked[0]?.rel ?? null
}

function drawingMatchesHint(relativePath: string, hint: string): boolean {
  if (!hint) return false
  const file = relativePath.split(/[/\\]/).pop() ?? relativePath
  const hintName = hint.split(/[/\\]/).pop() ?? hint
  const fileStem = file.replace(/\.[^.]+$/, '').toLowerCase()
  const hintStem = hintName.replace(/\.[^.]+$/, '').toLowerCase()
  return (
    file.toLowerCase() === hintName.toLowerCase() ||
    fileStem === hintStem ||
    fileStem.includes(hintStem) ||
    hintStem.includes(fileStem)
  )
}

function findNamedFloorplanRelativePath(workspaceRoot: string, hint: string): string | null {
  if (!hint) return null
  const matched = projectDrawings(workspaceRoot)
    .map((absolute) => relativeDrawing(workspaceRoot, absolute))
    .filter((rel) => drawingMatchesHint(rel, hint))
  if (matched.length === 0) return null
  matched.sort(
    (left, right) =>
      rankFloorplanPath(join(workspaceRoot, left)) - rankFloorplanPath(join(workspaceRoot, right)) ||
      left.localeCompare(right),
  )
  return matched[0] ?? null
}

function findProjectRasterRelativePath(workspaceRoot: string): string | null {
  const rasters = projectDrawings(workspaceRoot).filter((absolute) => {
    const ext = extname(absolute).toLowerCase()
    return !CAD_EXTS.has(ext) && rankFloorplanPath(absolute) <= 3
  })
  if (rasters.length === 0) return null
  rasters.sort(
    (left, right) => rankFloorplanPath(left) - rankFloorplanPath(right) || left.localeCompare(right),
  )
  return relativeDrawing(workspaceRoot, rasters[0]!)
}

function findFirstFloorplanRelativePath(workspaceRoot: string): string | null {
  const root = workspaceRoot.trim()
  if (!root || !existsSync(root)) return null
  // Pass 1: CAD only (avoid skill PNGs exhausting the walk budget).
  const cad = walkFloorplanFiles(root, { cadOnly: true, maxFiles: 40 })
  const files = cad.length > 0 ? cad : walkFloorplanFiles(root, { maxFiles: 80 })
  if (files.length === 0) return null
  const ranked = [...files].sort(
    (left, right) => rankFloorplanPath(left) - rankFloorplanPath(right) || left.localeCompare(right),
  )
  const absolute = ranked[0]!
  return relative(root, absolute).split('\\').join('/') || absolute
}

/** Prefer imports/<id>/source/* when a prior partial import already registered the DWG. */
function findImportSessionSourceRelativePath(workspaceRoot: string): string | null {
  const importsRoot = join(workspaceRoot, 'imports')
  if (!existsSync(importsRoot)) return null
  let sessions: string[]
  try {
    sessions = readdirSync(importsRoot)
  } catch {
    return null
  }
  for (const session of sessions.sort()) {
    const sourceDir = join(importsRoot, session, 'source')
    if (!existsSync(sourceDir)) continue
    const files = walkFloorplanFiles(sourceDir, { cadOnly: true, maxFiles: 10 })
    if (files.length === 0) continue
    return relative(workspaceRoot, files[0]!).split('\\').join('/')
  }
  return null
}

/** Search assistant WD, resolved WD, and parent of `.toolman/tasks/…` for drawings. */
/**
 * A DWG task must not parse a preview image just because the model named one.
 * An image named in the user message is still the requested drawing.
 */
export function resolveFloorplanParseSource(
  task: TaskPlanContext | undefined,
  requested: string,
): string {
  const asked = requested.trim()
  const text = `${task?.goal ?? ''} ${task?.title ?? ''}`
  const userNamedThis =
    Boolean(asked) && text.toLowerCase().includes(asked.split(/[/\\]/).pop()!.toLowerCase())
  const userAskedRaster = messageAsksForRaster(text)
  const requestedRaster = /\.(?:png|jpe?g|webp|bmp|tiff?|pdf)$/i.test(asked)
  if (asked && (userNamedThis || userAskedRaster) && !isGeneratedFloorplanArtifact(asked)) return asked
  if (asked && !requestedRaster && !isGeneratedFloorplanArtifact(asked)) return asked
  const discovered = findFloorplanRelativePathForTask(task)
  if (discovered && /\.(?:dwg|dxf)$/i.test(discovered)) return discovered
  return asked || discovered || ''
}

export function findFloorplanRelativePathForTask(task?: TaskPlanContext): string | null {
  if (!task) return null
  const roots: string[] = []
  try {
    const wd = resolveTaskToolWorkingDirectory(task)
    if (wd?.trim()) roots.push(wd.trim())
  } catch {
    // ignore
  }
  const resolved =
    typeof task.metadata?.resolvedWorkingDirectory === 'string'
      ? task.metadata.resolvedWorkingDirectory.trim()
      : ''
  if (resolved) roots.push(resolved)
  const workspaceRoot = task.workspaceRoot?.trim()
  if (workspaceRoot) {
    roots.push(workspaceRoot)
    const parent = workspaceRoot.match(/^(.*)\/\.toolman\/tasks(?:\/|$)/)?.[1]
    if (parent) roots.push(parent)
  }
  const requestText = `${task.goal ?? ''} ${task.title ?? ''}`
  const hint = requestedFloorplanHintFromText(requestText)
  const seen = new Set<string>()
  for (const root of roots) {
    if (!root || seen.has(root) || !existsSync(root)) continue
    seen.add(root)
    const named = findNamedFloorplanRelativePath(root, hint)
    if (named) return named
    const mentioned = findDrawingMentionedInText(root, requestText)
    if (mentioned) return mentioned
    if (messageAsksForRaster(requestText)) {
      const raster = findProjectRasterRelativePath(root)
      if (raster) return raster
    }
    const fromImport = findImportSessionSourceRelativePath(root)
    const fromWalk = findFirstFloorplanRelativePath(root)
    // Prefer project-root CAD; fall back to already-registered import source.
    const rel =
      fromWalk && rankFloorplanPath(join(root, fromWalk)) <= 1
        ? fromWalk
        : fromWalk || fromImport
    if (rel) return rel
  }
  return null
}
