import { summarizeStepOutput, type AgentTask, type TaskStepRecord } from '@toolman/shared'

const PLACEHOLDER_CONTENT_RE = /^(path,type,name|name,type,path)\n?$/i
const PREV_OUTPUT_TOKEN = /\{\{\s*PREV(?:IOUS)?_STEP_OUTPUT\s*\}\}/gi

function resolveToolBaseName(toolName: string): string {
  return (toolName.includes('__') ? toolName.split('__').pop() : toolName)?.toLowerCase() ?? toolName.toLowerCase()
}

export function findPreviousCompletedToolStep(
  task: AgentTask,
  beforeStepId: string,
): TaskStepRecord | undefined {
  const stepIndex = task.history.findIndex((step) => step.id === beforeStepId)
  if (stepIndex <= 0) return undefined

  for (let index = stepIndex - 1; index >= 0; index -= 1) {
    const step = task.history[index]!
    if (step.kind === 'tool' && step.status === 'completed') {
      return step
    }
  }

  return undefined
}

export function summarizeStepOutputText(step: TaskStepRecord): string | undefined {
  const output = step.output
  if (output && typeof output === 'object' && 'text' in output) {
    const text = (output as { text?: unknown }).text
    if (typeof text === 'string' && text.trim()) return text
  }
  return summarizeStepOutput(output)
}

function entityIdsFromListedArray(text: string): string[] {
  const listed = text.match(/['"]entity_ids['"]\s*:\s*\[([^\]]*)/)
  if (!listed?.[1]) return []
  return [...listed[1].matchAll(/['"]([^'"]+)['"]/g)]
    .map((item) => item[1] ?? '')
    .filter((id) => id.trim() && id !== RESOLVE_PLACEHOLDER)
}

function parseFsListOutput(text: string): Array<{ type: 'dir' | 'file'; name: string }> {
  const items: Array<{ type: 'dir' | 'file'; name: string }> = []
  for (const line of text.split('\n')) {
    const dirMatch = line.match(/^\[dir\]\s+(.+)$/)
    const fileMatch = line.match(/^\[file\]\s+(.+)$/)
    if (dirMatch?.[1]) {
      items.push({ type: 'dir', name: dirMatch[1].trim() })
    } else if (fileMatch?.[1]) {
      items.push({ type: 'file', name: fileMatch[1].trim() })
    }
  }
  return items
}

export function buildDirectoryCsvFromFsListOutput(text: string): string {
  const items = parseFsListOutput(text)
  const rows = ['path,type,name', ...items.map((item) => `.,${item.type},${item.name}`)]
  return `${rows.join('\n')}\n`
}

function isPlaceholderWriteContent(content: string): boolean {
  const trimmed = content.trim()
  if (!trimmed) return true
  if (PLACEHOLDER_CONTENT_RE.test(trimmed)) return true
  if (trimmed.length < 48 && trimmed.split('\n').length <= 2 && trimmed.split(',').length <= 4) {
    return true
  }
  return false
}

const SELECTION_PLACEHOLDER = '__SELECTION__'
const RESOLVE_PLACEHOLDER = '__RESOLVE__'

/** Pull entity IDs from get_selection_info / bridge selection JSON. */
export function extractEntityIdsFromSelectionOutput(text: string): string[] {
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>
    const entities = Array.isArray(parsed.entities)
      ? parsed.entities
      : Array.isArray((parsed.selection_info as { entities?: unknown } | undefined)?.entities)
        ? ((parsed.selection_info as { entities: unknown[] }).entities)
        : null
    if (!entities) return []
    const ids: string[] = []
    for (const entity of entities) {
      if (!entity || typeof entity !== 'object') continue
      const row = entity as { entityID?: unknown; entity_id?: unknown; id?: unknown }
      const raw = row.entityID ?? row.entity_id ?? row.id
      if (raw != null && String(raw).trim()) ids.push(String(raw))
    }
    return ids
  } catch {
    return []
  }
}

function needsSelectionEntityIds(args: Record<string, unknown>): boolean {
  const ids = args.entity_ids
  if (!Array.isArray(ids) || ids.length === 0) return true
  return ids.some(
    (id) => String(id) === SELECTION_PLACEHOLDER || String(id) === RESOLVE_PLACEHOLDER,
  )
}

/** True when wall_id is missing, a macro placeholder, or an LLM stub like 「待定墙ID」. */
function needsWallIdInjection(wallId: unknown): boolean {
  if (wallId == null) return true
  const text = String(wallId).trim()
  if (!text) return true
  if (text === SELECTION_PLACEHOLDER || text === RESOLVE_PLACEHOLDER) return true
  if (/^<.*>$/.test(text)) return true
  if (/待定|占位|placeholder|TBD|TODO|FIXME/i.test(text)) return true
  return false
}

const OPENING_WALL_PIECE_RE = /(?:窗台|门槛|过梁|左段|右段|sill|header|solid)(?:_\d+)?$/i

function entityIdFromRow(row: Record<string, unknown>): string | null {
  const raw = row.entityID ?? row.entity_id ?? row.id
  if (raw == null) return null
  const id = String(raw).trim()
  return id || null
}

function isOpeningWallPieceName(name: unknown): boolean {
  return typeof name === 'string' && OPENING_WALL_PIECE_RE.test(name.trim())
}

function previousQueryHasEntityList(text: string): boolean {
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>
    return Array.isArray(parsed.entities) || Array.isArray(parsed.entity_ids)
  } catch {
    return false
  }
}

/** Pull entity IDs from resolve_entities / query_entities JSON. */
function extractEntityIdsFromResolveOutput(
  text: string,
  options?: { skipOpeningWallPieces?: boolean },
): string[] {
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>
    const skipPieces = options?.skipOpeningWallPieces === true
    if (Array.isArray(parsed.entities)) {
      const ids: string[] = []
      for (const entity of parsed.entities) {
        if (!entity || typeof entity !== 'object') continue
        const row = entity as Record<string, unknown>
        if (skipPieces && isOpeningWallPieceName(row.name)) continue
        if (
          skipPieces &&
          typeof row.type === 'string' &&
          row.type !== 'group' &&
          row.type !== 'component'
        ) {
          continue
        }
        const id = entityIdFromRow(row)
        if (id) ids.push(id)
      }
      return ids
    }
    if (Array.isArray(parsed.entity_ids)) {
      return parsed.entity_ids.map(String).filter((id) => id.trim())
    }
    return []
  } catch {
    const listed = entityIdsFromListedArray(text)
    if (listed.length > 0) return listed
    return extractEntityIdsFromSelectionOutput(text)
  }
}

/** Inject prior tool output into args when planner used placeholders or fs_list → fs_write chains. */
export function injectStepContextIntoToolArgs(
  toolName: string,
  argsJson: string,
  previousOutput: string | undefined,
): string {
  if (!previousOutput?.trim()) {
    try {
      const args = JSON.parse(argsJson) as Record<string, unknown>
      if (args.skip_opening_wall_pieces === true) {
        delete args.skip_opening_wall_pieces
        return JSON.stringify(args)
      }
    } catch {
      return argsJson
    }
    return argsJson
  }

  let args: Record<string, unknown>
  try {
    args = JSON.parse(argsJson) as Record<string, unknown>
  } catch {
    return argsJson
  }

  const base = resolveToolBaseName(toolName)

  if (typeof args.content === 'string' && PREV_OUTPUT_TOKEN.test(args.content)) {
    args.content = args.content.replace(PREV_OUTPUT_TOKEN, previousOutput)
    return JSON.stringify(args)
  }

  if (base === 'fs_write' || base === 'fs_edit') {
    const content = typeof args.content === 'string' ? args.content : ''
    const prevLooksLikeList = /^\[(?:dir|file)\]/m.test(previousOutput)
    if (prevLooksLikeList && isPlaceholderWriteContent(content)) {
      args.content = buildDirectoryCsvFromFsListOutput(previousOutput)
      return JSON.stringify(args)
    }
  }

  const selectionTools =
    /^(move_entity|rotate_entity|scale_entity|apply_material|copy_entity|delete_entity|rename_entity|set_layer|create_group|move_into_group|explode_group|push_pull)$/

  if (selectionTools.test(base) && needsSelectionEntityIds(args)) {
    const ids = args.entity_ids
    const wantsResolve =
      Array.isArray(ids) && ids.some((id) => String(id) === RESOLVE_PLACEHOLDER)
    const skipOpeningWallPieces =
      base === 'delete_entity' && args.skip_opening_wall_pieces === true
    if (skipOpeningWallPieces) delete args.skip_opening_wall_pieces
    const fromPrev = wantsResolve
      ? extractEntityIdsFromResolveOutput(previousOutput, { skipOpeningWallPieces })
      : extractEntityIdsFromSelectionOutput(previousOutput)
    if (fromPrev.length > 0) {
      args.entity_ids = fromPrev
      // rename_entity MCP also accepts singular entity_id
      if (base === 'rename_entity' && fromPrev[0] && args.entity_id == null) {
        args.entity_id = fromPrev[0]
      }
    } else if (
      skipOpeningWallPieces ||
      (base === 'delete_entity' && wantsResolve && previousQueryHasEntityList(previousOutput))
    ) {
      args.entity_ids = []
    }
  }

  if (
    (base === 'rotate_entity' || base === 'scale_entity') &&
    args.use_selection_center === true
  ) {
    const center = extractSelectionCenter(previousOutput)
    if (center) {
      args.center_x = center[0]
      args.center_y = center[1]
      args.center_z = center[2]
    }
    delete args.use_selection_center
  }

  if (
    selectionTools.test(base) &&
    Array.isArray(args.entity_ids) &&
    args.entity_ids.length > 0 &&
    !args.entity_ids.includes(SELECTION_PLACEHOLDER)
  ) {
    return JSON.stringify(args)
  }

  // create_door / create_window take wall_id, not entity_ids — inject from
  // get_selection_info or resolve_entities so macros and LLM stubs both work.
  if ((base === 'create_door' || base === 'create_window') && needsWallIdInjection(args.wall_id)) {
    const preferResolve =
      String(args.wall_id ?? '') === RESOLVE_PLACEHOLDER ||
      /待定|占位|placeholder|TBD/i.test(String(args.wall_id ?? ''))
    const fromPrev = preferResolve
      ? extractEntityIdsFromResolveOutput(previousOutput)
      : extractEntityIdsFromSelectionOutput(previousOutput)
    const resolved =
      fromPrev[0] ||
      (preferResolve ? null : extractEntityIdsFromResolveOutput(previousOutput)[0]) ||
      (preferResolve ? extractEntityIdsFromSelectionOutput(previousOutput)[0] : null)
    if (resolved) {
      args.wall_id = resolved
    }
  }

  return JSON.stringify(args)
}

function extractSelectionCenter(text: string): [number, number, number] | null {
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>
    const entities = Array.isArray(parsed.entities)
      ? parsed.entities
      : Array.isArray((parsed.selection_info as { entities?: unknown } | undefined)?.entities)
        ? ((parsed.selection_info as { entities: unknown[] }).entities)
        : null
    const first = entities?.[0]
    if (!first || typeof first !== 'object') return null
    const bbox = (first as { bounding_box?: unknown }).bounding_box
    if (!bbox || typeof bbox !== 'object') return null
    const box = bbox as { min?: unknown; max?: unknown }
    if (!Array.isArray(box.min) || !Array.isArray(box.max) || box.min.length < 3 || box.max.length < 3) {
      return null
    }
    const min = box.min.map(Number)
    const max = box.max.map(Number)
    return [
      (min[0]! + max[0]!) / 2,
      (min[1]! + max[1]!) / 2,
      (min[2]! + max[2]!) / 2,
    ]
  } catch {
    return null
  }
}
