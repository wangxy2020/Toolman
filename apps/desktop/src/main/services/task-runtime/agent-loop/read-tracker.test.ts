import { describe, expect, it } from 'vitest'

import { createRepeatedReadTracker } from './read-tracker'
import { RECIPE_TOOL_NAMES } from './recipe-tool-names'

const read = (section: string) => ({ name: RECIPE_TOOL_NAMES.readModel, arguments: JSON.stringify({ section }) })

describe('repeated read tracker', () => {
  it('does not count distinct reads as idle (summary → walls → openings → spaces)', () => {
    const tracker = createRepeatedReadTracker()
    for (const section of ['summary', 'walls', 'openings', 'spaces', 'furniture']) {
      expect(tracker.observe([read(section)])).toBe(0)
    }
  })

  it('counts rounds that only repeat earlier reads', () => {
    const tracker = createRepeatedReadTracker()
    tracker.observe([read('walls')])
    expect(tracker.observe([read('walls')])).toBe(1)
    expect(tracker.observe([read('walls')])).toBe(2)
  })

  it('forgets earlier reads after a tool that can change the files', () => {
    const tracker = createRepeatedReadTracker()
    tracker.observe([read('walls')])
    tracker.observe([read('walls')])
    expect(tracker.observe([{ name: RECIPE_TOOL_NAMES.correct, arguments: '{}' }])).toBe(0)
    expect(tracker.observe([read('walls')])).toBe(0)
  })

  it('counts repeated SketchUp scene queries, ignoring a larger limit', () => {
    const tracker = createRepeatedReadTracker()
    const resolve = (limit: number) => ({
      name: 'mcp__sketchup-mcp-server__resolve_entities',
      arguments: JSON.stringify({ limit, name_regex: '.*吊顶.*' }),
    })
    expect(tracker.observe([resolve(300)])).toBe(0)
    expect(tracker.observe([resolve(500)])).toBe(1)
    expect(tracker.observe([resolve(1000)])).toBe(2)
    expect(tracker.observe([{ name: 'mcp__sketchup-mcp-server__create_group', arguments: '{}' }])).toBe(0)
  })
})
