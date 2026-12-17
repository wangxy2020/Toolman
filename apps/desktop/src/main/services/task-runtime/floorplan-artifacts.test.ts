import { mkdirSync, mkdtempSync, writeFileSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { pruneFloorplanWorkspace, USER_FACING_QA_FILES } from './floorplan-artifacts'

describe('pruneFloorplanWorkspace', () => {
  it('keeps only user-facing QA previews and drops debug work files', () => {
    const root = mkdtempSync(join(tmpdir(), 'tm-prune-'))
    mkdirSync(join(root, 'scripts/su_phases'), { recursive: true })
    mkdirSync(join(root, '.toolman/work'), { recursive: true })
    for (const name of USER_FACING_QA_FILES) {
      writeFileSync(join(root, 'scripts/su_phases', name), 'keep')
    }
    writeFileSync(join(root, 'scripts/su_phases/floorplan_parse_report.md'), 'drop')
    writeFileSync(join(root, 'scripts/su_phases/tmp_debug.png'), 'drop')
    writeFileSync(join(root, '.toolman/work/render_plan.py'), 'drop')
    writeFileSync(join(root, '.toolman/work/cmp.png'), 'drop')
    writeFileSync(join(root, 'design_architecture.json'), '{"walls":{}}')
    writeFileSync(join(root, 'design_model.json'), '{"kind":"design_model_index"}')

    pruneFloorplanWorkspace(root)

    for (const name of USER_FACING_QA_FILES) {
      expect(existsSync(join(root, 'scripts/su_phases', name))).toBe(true)
    }
    expect(existsSync(join(root, 'scripts/su_phases/floorplan_parse_report.md'))).toBe(false)
    expect(existsSync(join(root, 'scripts/su_phases/tmp_debug.png'))).toBe(false)
    expect(existsSync(join(root, '.toolman/work'))).toBe(false)
    expect(existsSync(join(root, 'design_architecture.json'))).toBe(true)
    expect(readFileSync(join(root, 'design_model.json'), 'utf8')).toContain('design_model_index')
  })
})
