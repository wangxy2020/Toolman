import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { PARSE_JSON_PATH } from '../floorplan-artifacts'
import {
  describePlanScope,
  isWholeDrawingPlan,
  planCandidatesForModel,
  readPlanCandidates,
  resolvePlanScope,
  type PlanCandidate,
} from './plan-selection'

const candidates: PlanCandidate[] = [
  { id: 'plan_1', position: '左上', selected: true, used_for: ['walls'], region: '0,10,5,15' },
  { id: 'plan_2', position: '右上', selected: false, same_layout_as_selected: false, region: '20,10,25,15' },
  {
    id: 'plan_3',
    position: '右下',
    selected: false,
    same_layout_as_selected: true,
    used_for: ['furniture_registered_onto_walls'],
    region: '20,-20,25,-15',
  },
]

function workspace(json: unknown): string {
  const root = mkdtempSync(join(tmpdir(), 'tm-plan-'))
  mkdirSync(join(root, '.toolman', 'su'), { recursive: true })
  writeFileSync(join(root, PARSE_JSON_PATH), JSON.stringify(json))
  return root
}

describe('plan selection', () => {
  it('keeps the whole sheet for a plan that repeats the wall plan', () => {
    expect(resolvePlanScope(candidates, 'plan_3')?.scope).toEqual({ focus: '20,-20,25,-15' })
    expect(resolvePlanScope(candidates, '右下角')?.scope).toEqual({ focus: '20,-20,25,-15' })
    expect(resolvePlanScope(candidates, 'plan_1')?.scope).toEqual({ focus: '0,10,5,15' })
  })

  it('crops to a different design, a raw region, or when only that plan is wanted', () => {
    expect(resolvePlanScope(candidates, '右上')?.scope).toEqual({ region: '20,10,25,15' })
    expect(resolvePlanScope(candidates, 'plan_3', true)?.scope).toEqual({ region: '20,-20,25,-15' })
    expect(resolvePlanScope(candidates, '1, 2, 3, 4')?.scope).toEqual({ region: '1,2,3,4' })
  })

  it('returns null for an unknown plan and recognises whole-drawing requests', () => {
    expect(resolvePlanScope(candidates, '左下')).toBeNull()
    expect(resolvePlanScope(candidates, '')).toBeNull()
    expect(isWholeDrawingPlan('全部')).toBe(true)
    expect(isWholeDrawingPlan('plan_1')).toBe(false)
  })

  it('reads candidates and the previous scope of the same drawing', () => {
    const root = workspace({ source_file: 'PLY.dwg', plan_candidates: candidates, plan_focus: '20,-20,25,-15' })
    expect(readPlanCandidates(root, 'PLY.dwg')).toEqual({
      candidates,
      restricted: false,
      scope: { region: undefined, focus: '20,-20,25,-15' },
    })
    expect(readPlanCandidates(root, 'other.dwg')).toBeNull()
  })

  it('tells the model where walls and furniture came from', () => {
    const note = describePlanScope({ focus: '20,-20,25,-15' }, candidates[2]!, candidates, false)
    expect(note).toContain('plan_1')
    expect(note).toContain('家具取自这张平面')
    expect(note).toContain('plan_only=true')
  })

  it('hides raw regions from the model-facing list', () => {
    expect(planCandidatesForModel(candidates)[1]).toEqual({
      id: 'plan_2',
      position: '右上',
      selected: false,
      same_layout_as_selected: false,
    })
  })
})
