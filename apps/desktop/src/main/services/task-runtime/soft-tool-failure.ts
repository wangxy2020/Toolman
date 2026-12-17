/**
 * MCP SketchUp tools often return failure as prose (not thrown, not always JSON).
 * Shared detector so tool-runner, evidence, digest, and retry all agree.
 */

/**
 * MCP tool JSON `status` values that mean the invocation failed (not a useful
 * review/pass outcome). Keep in sync with vendor/.../mcp_tool_status.py.
 */
const SOFT_STATUS_RE =
  /^(failed|error|blocked|blocked_by_qa|geometry_qa_failed|topology_qa_failed|openings_qa_failed|furniture_clearance_failed|visual_compare_failed|cleanup_failed|not_executed|post_execution_audit_failed|incomplete|rejected|invalid)$/i

type SoftFailureJson = {
  error?: unknown
  reason?: unknown
  status?: unknown
  execution_qa?: {
    A_dup?: unknown
    B_bad_overlap?: unknown
    C_junction?: unknown
    failed?: unknown
  }
  geometry_qa?: {
    blockers?: Array<{
      relation?: unknown
      wall_ids?: unknown
      detail?: unknown
    }>
  }
}

function isConstraintValidationResult(parsed: SoftFailureJson & { checked_count?: unknown }): boolean {
  if (typeof parsed.checked_count !== 'number' || typeof parsed.status !== 'string') return false
  return ['passed', 'failed', 'no_constraints'].includes(parsed.status.toLowerCase())
}

export function looksLikeMcpSoftToolFailure(output: string): boolean {
  const text = output.trim()
  if (!text) return false
  if (/^\s*Error\s*:/i.test(text)) return true
  if (
    /Import source pipeline failed\b/i.test(text) ||
    /Floorplan import failed\b/i.test(text) ||
    /^Import failed\b/i.test(text) ||
    /Project execution failed\b/i.test(text) ||
    /Project state failed\b/i.test(text) ||
    /Invalid design model\b/i.test(text) ||
    /\bsource_path, source_reference, or import_id is required\b/i.test(text) ||
    /File not found:.*design_model\.json/i.test(text) ||
    /No design_model\.json and scene query returned no entities/i.test(text)
  ) {
    return true
  }
  if (!text.startsWith('{')) return false
  try {
    const parsed = JSON.parse(text) as SoftFailureJson
    if (!parsed || typeof parsed !== 'object') return false
    if (typeof parsed.status !== 'string') return false
    // Source-constraint validation returns status=failed when checks do not pass.
    // That is a completed validation result, not a failed tool invocation.
    if (isConstraintValidationResult(parsed)) return false
    // Treat non-success execute_project_model outcomes as step failures so
    // half-built scenes are not marked completed / "建模成功".
    return SOFT_STATUS_RE.test(parsed.status)
  } catch {
    return false
  }
}

function formatBlockerLine(blocker: {
  relation?: unknown
  wall_ids?: unknown
  detail?: unknown
}): string {
  const relation = typeof blocker.relation === 'string' ? blocker.relation : 'issue'
  const ids = Array.isArray(blocker.wall_ids)
    ? blocker.wall_ids.map((id) => String(id)).filter(Boolean).slice(0, 2)
    : []
  const detail =
    typeof blocker.detail === 'string' && blocker.detail.trim()
      ? blocker.detail.trim().slice(0, 120)
      : ''
  const idPart = ids.length ? ` [${ids.join(', ')}]` : ''
  return detail ? `${relation}${idPart}: ${detail}` : `${relation}${idPart}`
}

/** Extract a short error message from soft-failure output. */
export function readMcpSoftToolFailureMessage(output: string): string | null {
  if (!looksLikeMcpSoftToolFailure(output)) return null
  const text = output.trim()
  if (text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text) as SoftFailureJson
      if (typeof parsed.error === 'string' && parsed.error.trim()) {
        return parsed.error.trim()
      }

      const parts: string[] = []
      if (typeof parsed.status === 'string' && parsed.status.trim()) {
        parts.push(parsed.status.trim())
      }
      if (typeof parsed.reason === 'string' && parsed.reason.trim()) {
        parts.push(parsed.reason.trim())
      }
      const qa = parsed.execution_qa
      // Bridge failures: prefer reason; A/B/C alone is misleading when status=failed.
      if (qa && parsed.status !== 'failed' && parsed.status !== 'error') {
        parts.push(
          `A=${qa.A_dup ?? 0} B=${qa.B_bad_overlap ?? 0} C=${qa.C_junction ?? 0}`,
        )
      } else if (qa && !parts.some((p) => p.includes('A='))) {
        const failed = Number(qa.failed ?? 0)
        if (failed > 0) {
          parts.push(`bridge_failed_walls=${failed}`)
        }
      }
      const blockers = parsed.geometry_qa?.blockers
      if (Array.isArray(blockers) && blockers.length > 0) {
        const lines = blockers.slice(0, 5).map(formatBlockerLine)
        const more = blockers.length > 5 ? ` (+${blockers.length - 5} more)` : ''
        parts.push(`blockers: ${lines.join(' | ')}${more}`)
      }
      if (parts.length > 0) return parts.join(' · ')
    } catch {
      // fall through
    }
  }
  // Never dump multi-KB JSON (full design_model) into the agent transcript.
  if (text.length > 600) return `${text.slice(0, 600)}…`
  return text
}
