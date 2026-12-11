import {
  isTaskToolStepRecord,
  parseTaskToolStepInput,
  type AgentTask,
} from '@toolman/shared'

type BBox = { min: number[]; max: number[] }

function readStepOutputText(output: unknown): string {
  if (!output || typeof output !== 'object') return ''
  const text = (output as { text?: unknown }).text
  return typeof text === 'string' ? text : ''
}

function tryParseJson(text: string): Record<string, unknown> | null {
  const trimmed = text.trim()
  if (!trimmed) return null
  try {
    // Ruby/MCP sometimes returns Python dict repr; try JSON first.
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      return JSON.parse(trimmed) as Record<string, unknown>
    }
  } catch {
    /* fall through */
  }
  try {
    const normalized = trimmed
      .replace(/'/g, '"')
      .replace(/\bNone\b/g, 'null')
      .replace(/\bTrue\b/g, 'true')
      .replace(/\bFalse\b/g, 'false')
    return JSON.parse(normalized) as Record<string, unknown>
  } catch {
    return null
  }
}

function asBBox(value: unknown): BBox | null {
  if (!value || typeof value !== 'object') return null
  const row = value as { min?: unknown; max?: unknown }
  if (!Array.isArray(row.min) || !Array.isArray(row.max)) return null
  if (row.min.length < 3 || row.max.length < 3) return null
  return {
    min: row.min.map(Number),
    max: row.max.map(Number),
  }
}

function centerOf(box: BBox): [number, number, number] {
  return [
    (box.min[0]! + box.max[0]!) / 2,
    (box.min[1]! + box.max[1]!) / 2,
    (box.min[2]! + box.max[2]!) / 2,
  ]
}

function parseRequestedDelta(argsJson: string): [number, number, number] | null {
  try {
    const args = JSON.parse(argsJson || '{}') as Record<string, unknown>
    if (
      typeof args.delta_x === 'number' ||
      typeof args.delta_y === 'number' ||
      typeof args.delta_z === 'number'
    ) {
      return [Number(args.delta_x) || 0, Number(args.delta_y) || 0, Number(args.delta_z) || 0]
    }
  } catch {
    return null
  }
  return null
}

export type GeomEvidenceResult = { ok: true } | { ok: false; reason: string }

/**
 * For completed move/copy steps: require before/after bbox and |actual−requested| ≤ toleranceMm.
 * Soft-pass when tool output lacks bbox (older bridge) — caller may still require tool success.
 */
export function validateMoveDeltaEvidence(
  task: AgentTask,
  toleranceMm = 1,
): GeomEvidenceResult {
  const moveSteps = task.history.filter((step) => {
    if (step.status !== 'completed' || !isTaskToolStepRecord(step)) return false
    const toolName = parseTaskToolStepInput(step.input).toolName
    return /move_entity|copy_entity/i.test(toolName)
  })
  if (moveSteps.length === 0) {
    return { ok: true }
  }

  for (const step of moveSteps) {
    const input = parseTaskToolStepInput(step.input)
    const requested =
      parseRequestedDelta(typeof input.argsJson === 'string' ? input.argsJson : '{}') ?? null
    const payload = tryParseJson(readStepOutputText(step.output))
    if (!payload) {
      // Older bridge without JSON — cannot enforce geom; do not false-pass strict goals.
      return { ok: false, reason: `步骤「${step.title}」缺少可解析的几何回执` }
    }
    const before = asBBox(payload.before_bbox)
    const after = asBBox(payload.after_bbox)
    if (!before || !after) {
      return {
        ok: false,
        reason: `步骤「${step.title}」缺少 before_bbox/after_bbox，无法做公差验收`,
      }
    }
    if (!requested) continue
    const c0 = centerOf(before)
    const c1 = centerOf(after)
    const actual: [number, number, number] = [c1[0] - c0[0], c1[1] - c0[1], c1[2] - c0[2]]
    for (let i = 0; i < 3; i += 1) {
      const err = Math.abs(actual[i]! - requested[i]!)
      if (err > toleranceMm) {
        return {
          ok: false,
          reason: `位移超差：轴${['x', 'y', 'z'][i]} 请求 ${requested[i]}mm，实测 ${actual[i]?.toFixed(1)}mm（公差 ${toleranceMm}mm）`,
        }
      }
    }
  }
  return { ok: true }
}

/** Clearance / align: require measure_clearance ≤ maxClearanceMm when present. */
export function validateClearanceEvidence(
  task: AgentTask,
  maxClearanceMm = 50,
): GeomEvidenceResult {
  const steps = task.history.filter((step) => {
    if (step.status !== 'completed' || !isTaskToolStepRecord(step)) return false
    const toolName = parseTaskToolStepInput(step.input).toolName
    return /measure_clearance/i.test(toolName)
  })
  if (steps.length === 0) return { ok: true }

  for (const step of steps) {
    const payload = tryParseJson(readStepOutputText(step.output))
    const clearance = payload && typeof payload.clearance_mm === 'number' ? payload.clearance_mm : null
    if (clearance == null) {
      return { ok: false, reason: `步骤「${step.title}」缺少 clearance_mm` }
    }
    if (clearance > maxClearanceMm) {
      return {
        ok: false,
        reason: `净距超差：${clearance}mm > ${maxClearanceMm}mm`,
      }
    }
  }
  return { ok: true }
}

export function validateGeomEvidence(task: AgentTask): GeomEvidenceResult {
  const move = validateMoveDeltaEvidence(task)
  if (!move.ok) return move
  return validateClearanceEvidence(task)
}

/** True when task history contains at least one transform with before/after bbox. */
export function hasGeomPassEvidence(task: AgentTask): boolean {
  return task.history.some((step) => {
    if (step.status !== 'completed' || !isTaskToolStepRecord(step)) return false
    const toolName = parseTaskToolStepInput(step.input).toolName
    if (!/move_entity|rotate_entity|scale_entity|copy_entity|measure_clearance/i.test(toolName)) {
      return false
    }
    const payload = tryParseJson(readStepOutputText(step.output))
    if (!payload) return false
    if (/measure_clearance/i.test(toolName)) {
      return typeof payload.clearance_mm === 'number'
    }
    return Boolean(asBBox(payload.before_bbox) && asBBox(payload.after_bbox))
  })
}
