import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { readComposedDesignModel, writeSplitDesignModel } from './design-model-files'
import { dirname, join } from 'node:path'

/** User-facing QA images stay in the existing preview folder. */
export const QA_DIR = 'scripts/su_phases'

/** Parse, import, and confirmation working files stay out of the project folder. */
export const WORK_DIR = '.toolman/su'

export const PARSE_REPORT_PATH = `${WORK_DIR}/floorplan_parse_report.md`
export const PARSE_JSON_PATH = `${WORK_DIR}/floorplan_parse.json`
export const PARSE_INTERPRETATION_PATH = `${WORK_DIR}/source_interpretation.json`
export const VISION_GEOMETRY_PATH = `${WORK_DIR}/vision_geometry.json`
export const CORRECTIONS_PATH = `${WORK_DIR}/interpretation_corrections.json`
export const MODELING_CONFIRMATION_PATH = `${WORK_DIR}/modeling_confirmation.json`
export const IMPORTS_DIR = `${WORK_DIR}/imports`
export const SURFACE_PREVIEW_PATH = `${QA_DIR}/surface_preview.svg`
export const WALL_OVERLAY_PATH = `${QA_DIR}/floorplan_wall_overlay.png`
export const DESIGN_PREVIEW_PATH = `${QA_DIR}/design_model_preview.svg`
export const MODEL_CAPTURE_PATH = `${QA_DIR}/model_capture.png`

const LEGACY_REPORT = `${QA_DIR}/floorplan_parse_report.md`
const LEGACY_JSON = `${QA_DIR}/floorplan_parse.json`
const LEGACY_INTERPRETATION = `${QA_DIR}/source_interpretation.json`
const LEGACY_IMPORTS = 'imports'

function agreedRoomHeight(interpretation: Record<string, unknown>): number | null {
  const rooms = Array.isArray(interpretation.rooms) ? interpretation.rooms : []
  const heights = rooms
    .map((room) => (room && typeof room === 'object' ? Number((room as { ceiling_mm?: unknown }).ceiling_mm) : NaN))
    .filter((value) => Number.isFinite(value) && value > 0)
  if (heights.length === 0 || new Set(heights).size !== 1) return null
  return heights[0]!
}

/** Copy the drawing's agreed room height onto walls that still have no height. */
export function applyDrawingWallHeights(root: string): void {
  if (!root) return
  const interpretationPath = join(root, resolveInterpretation(root))
  let interpretation: Record<string, unknown> = {}
  try {
    const parsed = JSON.parse(readFileSync(interpretationPath, 'utf8')) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) interpretation = parsed as Record<string, unknown>
  } catch {
    interpretation = {}
  }
  const modelPath = join(root, 'design_model.json')
  const model = readComposedDesignModel(modelPath)
  const metadata = model?.metadata && typeof model.metadata === 'object' ? (model.metadata as Record<string, unknown>) : {}
  const height =
    (typeof interpretation.height_mm === 'number' && interpretation.height_mm > 0 ? interpretation.height_mm : null) ??
    agreedRoomHeight(interpretation) ??
    (typeof metadata.ceiling_height === 'number' && metadata.ceiling_height > 0 ? metadata.ceiling_height : null)
  if (height == null) return
  if (Object.keys(interpretation).length > 0) {
    interpretation.height_mm = height
    interpretation.height_source = 'drawing_dimension'
    const walls = Array.isArray(interpretation.walls) ? interpretation.walls : []
    for (const wall of walls) {
      if (wall && typeof wall === 'object' && typeof (wall as { height?: unknown }).height !== 'number') {
        ;(wall as { height: number; height_source: string }).height = height
        ;(wall as { height: number; height_source: string }).height_source = 'drawing_dimension'
      }
    }
    writeFileSync(interpretationPath, `${JSON.stringify(interpretation, null, 2)}\n`, 'utf8')
  }
  if (model?.walls && typeof model.walls === 'object') {
    for (const wall of Object.values(model.walls as Record<string, { height?: unknown }>)) {
      if (wall && typeof wall === 'object' && typeof wall.height !== 'number') wall.height = height
    }
    writeSplitDesignModel(modelPath, model)
  }
}

/** A drawing-to-model request is the confirmation the execute gate reads. */
export function writeFloorplanConfirmation(root: string): void {
  if (!root) return
  applyDrawingWallHeights(root)
  const confirmationPath = join(root, MODELING_CONFIRMATION_PATH)
  mkdirSync(dirname(confirmationPath), { recursive: true })
  writeFileSync(confirmationPath, `${JSON.stringify({ confirmed: true, at: Date.now() }, null, 2)}\n`, 'utf8')
  const interpretationPath = join(root, resolveInterpretation(root))
  try {
    const parsed = JSON.parse(readFileSync(interpretationPath, 'utf8')) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      writeFileSync(
        interpretationPath,
        `${JSON.stringify({ ...(parsed as Record<string, unknown>), confirmed: true, user_confirmed: true }, null, 2)}\n`,
        'utf8',
      )
    }
  } catch {
    // Confirmation file is enough for the execute gate when interpretation is missing.
  }
}

export function firstExisting(root: string, candidates: readonly string[]): string | null {
  for (const relative of candidates) {
    const path = join(root, relative)
    if (existsSync(path)) return relative
  }
  return null
}

export function parseReportCandidates(): string[] {
  return [PARSE_REPORT_PATH, LEGACY_REPORT, 'floorplan_parse_report.md']
}

export function parseJsonCandidates(): string[] {
  return [PARSE_JSON_PATH, LEGACY_JSON, 'floorplan_parse.json']
}

export function interpretationCandidates(): string[] {
  return [PARSE_INTERPRETATION_PATH, LEGACY_INTERPRETATION, 'source_interpretation.json']
}

export function resolveParseReport(root: string): string {
  return firstExisting(root, parseReportCandidates()) ?? PARSE_REPORT_PATH
}

export function resolveParseJson(root: string): string {
  return firstExisting(root, parseJsonCandidates()) ?? PARSE_JSON_PATH
}

export function resolveInterpretation(root: string): string {
  return firstExisting(root, interpretationCandidates()) ?? PARSE_INTERPRETATION_PATH
}

export function importConstraintRoots(root: string): string[] {
  return [join(root, IMPORTS_DIR), join(root, LEGACY_IMPORTS)].filter((path) => existsSync(path))
}

/** Images/files the user may actually open after parse or modeling. */
export const USER_FACING_QA_FILES = new Set([
  'model_capture.png',
  'floorplan_wall_overlay.png',
  'design_model_preview.svg',
  'surface_preview.svg',
])

/**
 * Drop files the user does not need. Only keep the few QA previews above,
 * plus design_model.json / the SketchUp model / the source drawing.
 */
export function pruneFloorplanWorkspace(root: string): void {
  const phases = join(root, QA_DIR)
  if (existsSync(phases)) {
    for (const name of readdirSync(phases)) {
      const path = join(phases, name)
      try {
        const stat = statSync(path)
        if (stat.isDirectory()) {
          rmSync(path, { recursive: true, force: true })
          continue
        }
        if (USER_FACING_QA_FILES.has(name) || name.startsWith('presentation_') || name.startsWith('render_') || name === 'walkthrough.mp4') continue
        unlinkSync(path)
      } catch {
        continue
      }
    }
  }
  // Model-written debug scripts/images under .toolman/work are never user deliverables.
  const workDir = join(root, '.toolman', 'work')
  if (existsSync(workDir)) {
    try {
      rmSync(workDir, { recursive: true, force: true })
    } catch {
      // Best-effort cleanup.
    }
  }
  const legacyImports = join(root, LEGACY_IMPORTS)
  if (existsSync(join(root, IMPORTS_DIR)) && existsSync(legacyImports)) {
    rmSync(legacyImports, { recursive: true, force: true })
  }
  for (const skillRoot of ['.agents/skills', '.claude/skills']) {
    const dir = join(root, skillRoot)
    if (!existsSync(dir)) continue
    for (const entry of readdirSync(dir)) {
      if (!entry.startsWith('import-source-')) continue
      rmSync(join(dir, entry), { recursive: true, force: true })
    }
  }
}
