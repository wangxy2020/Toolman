import { existsSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'

import { resolveParseJson } from '../floorplan-artifacts'

/** One wall cluster in a drawing that holds several plans (written by the vector parse). */
export interface PlanCandidate {
  id: string
  position: string
  selected: boolean
  wall_segment_count?: number
  wall_length_m?: number
  size_mm?: [number, number]
  /** Walls are an exact translated copy of the plan the walls were taken from. */
  same_layout_as_selected?: boolean
  /** What the whole-drawing parse took from this plan: walls, furniture. */
  used_for?: string[]
  /** Raw CAD units "x1,y1,x2,y2", fed back to the parse as PLAN_REGION / PLAN_FOCUS. */
  region: string
}

interface PlanCandidateRead {
  candidates: PlanCandidate[]
  /** The last parse already ran inside one plan region, so the list is not the whole drawing. */
  restricted: boolean
  scope: PlanScope
}

/** region crops the parse to one plan; focus keeps the whole sheet and prefers that plan's furniture. */
export interface PlanScope {
  region?: string
  focus?: string
}

const REGION_RE = /^\s*-?\d+(?:\.\d+)?(?:\s*,\s*-?\d+(?:\.\d+)?){3}\s*$/
const WHOLE_DRAWING_RE = /^(?:全部|整张|所有|自动|all|auto|none)$/i

export function readPlanCandidates(root: string, source: string): PlanCandidateRead | null {
  const path = join(root, resolveParseJson(root))
  if (!existsSync(path)) return null
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as {
      source_file?: unknown
      plan_candidates?: unknown
      plan_region?: unknown
      plan_focus?: unknown
    }
    if (source && typeof parsed.source_file === 'string' && basename(parsed.source_file) !== basename(source)) {
      return null
    }
    const candidates = Array.isArray(parsed.plan_candidates)
      ? parsed.plan_candidates.filter(
          (item): item is PlanCandidate =>
            Boolean(item) && typeof item === 'object' && typeof (item as PlanCandidate).region === 'string',
        )
      : []
    const region = typeof parsed.plan_region === 'string' && parsed.plan_region ? parsed.plan_region : undefined
    const focus = typeof parsed.plan_focus === 'string' && parsed.plan_focus ? parsed.plan_focus : undefined
    return { candidates, restricted: Boolean(region), scope: { region, focus } }
  } catch {
    return null
  }
}

function normalizePosition(value: string): string {
  return value.replace(/[\s角侧边方面那张的个]/g, '').replace(/^(?:图纸|平面图?)/, '')
}

export function isWholeDrawingPlan(plan: string): boolean {
  return WHOLE_DRAWING_RE.test(plan.trim())
}

function findPlanCandidate(candidates: readonly PlanCandidate[], plan: string): PlanCandidate | null {
  const wanted = plan.trim()
  if (!wanted) return null
  const byId = candidates.find((item) => item.id.toLowerCase() === wanted.toLowerCase())
  if (byId) return byId
  const position = normalizePosition(wanted)
  const byPosition = candidates.filter((item) => normalizePosition(item.position) === position)
  return byPosition.length === 1 ? byPosition[0]! : null
}

/**
 * `plan` is a candidate id ("plan_3"), its position label ("右下"), or a raw
 * region "x1,y1,x2,y2" in drawing units. A plan whose walls repeat the plan the
 * walls came from stays on the whole sheet (focus) so registration keeps the
 * cleaner wall copy; a different design, a raw region, or `only` crops to it.
 */
export function resolvePlanScope(
  candidates: readonly PlanCandidate[],
  plan: string,
  only = false,
): { scope: PlanScope; candidate: PlanCandidate | null } | null {
  const wanted = plan.trim()
  if (!wanted) return null
  if (REGION_RE.test(wanted)) return { scope: { region: wanted.replace(/\s+/g, '') }, candidate: null }
  const candidate = findPlanCandidate(candidates, wanted)
  if (!candidate) return null
  const sharesLayout = candidate.selected || candidate.same_layout_as_selected === true
  return {
    scope: sharesLayout && !only ? { focus: candidate.region } : { region: candidate.region },
    candidate,
  }
}

/** Candidate list as shown to the model — the raw region strings stay internal. */
export function planCandidatesForModel(candidates: readonly PlanCandidate[]): Array<Omit<PlanCandidate, 'region'>> {
  return candidates.map(({ region: _region, ...rest }) => rest)
}

export function describePlanScope(
  scope: PlanScope,
  candidate: PlanCandidate | null,
  candidates: readonly PlanCandidate[],
  reused: boolean,
): string {
  const prefix = reused ? '沿用上次指定的平面' : '指定平面'
  const name = candidate ? `${candidate.id}（${candidate.position}）` : ''
  if (scope.region) {
    return `${prefix}${name}：只用这张平面自己的线条解析（其他平面已裁掉）。plan 填「全部」恢复整张图纸解析。`
  }
  if (scope.focus) {
    const wallsFrom = candidates.find((item) => item.selected)
    const furnished = candidate?.used_for?.some((role) => role.startsWith('furniture')) === true
    const wallsNote =
      wallsFrom && candidate && wallsFrom.id !== candidate.id
        ? `它与 ${wallsFrom.id}（${wallsFrom.position}）墙体布局完全相同，墙线取自 ${wallsFrom.id}（整张图纸解析的结果）` +
          (furnished ? '，家具取自这张平面并对齐到同一套墙上' : '，这张平面里没有找到可用的家具方案')
        : `墙线取自这张平面${furnished ? '，家具也取自这张平面' : ''}`
    return `${prefix}${name}：${wallsNote}。需要只用这张平面自己的线条时，传 plan_only=true。`
  }
  return ''
}
