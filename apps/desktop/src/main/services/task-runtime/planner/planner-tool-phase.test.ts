import { describe, expect, it } from 'vitest'

import { listPlannerToolsForPhase, SKETCHUP_BRANCH_PHASE_TOOLS } from './planner-tool-utils'

describe('listPlannerToolsForPhase', () => {
  it('returns a short branch allowlist', () => {
    const tools = listPlannerToolsForPhase('branch')
    expect(tools.every((name) => name.includes('sketchup-mcp-server'))).toBe(true)
    expect(tools.some((name) => name.endsWith('__move_entity'))).toBe(true)
    expect(tools.some((name) => name.endsWith('__import_source_pipeline'))).toBe(false)
    expect(tools).toHaveLength(SKETCHUP_BRANCH_PHASE_TOOLS.length)
    expect(tools.length).toBeLessThan(listPlannerToolsForPhase('trunk').length)
    expect(tools.some((name) => name.endsWith('__resolve_entities'))).toBe(true)
  })

  it('returns organize-phase tools', () => {
    const tools = listPlannerToolsForPhase('organize')
    expect(tools.some((name) => name.endsWith('__organize_project_entities'))).toBe(true)
    expect(tools.some((name) => name.endsWith('__get_bridge_info'))).toBe(false)
  })
})
