import { describe, expect, it } from 'vitest'
import type { ContentBlock } from '@toolman/shared'

import {
  groupContentBlocksForDisplay,
  groupMessageSegmentsForDisplay,
  summarizeToolNameCounts,
} from './group-message-tools'

function tool(
  id: string,
  name: string,
  status: 'running' | 'done' | 'failed' = 'done',
): ContentBlock {
  return { type: 'tool', toolCallId: id, name, status, result: 'ok' }
}

describe('groupContentBlocksForDisplay', () => {
  it('keeps a single tool as a plain block', () => {
    const blocks: ContentBlock[] = [
      { type: 'text', text: 'hi' },
      tool('1', 'create_wall'),
      { type: 'text', text: 'done' },
    ]
    const parts = groupContentBlocksForDisplay(blocks)
    expect(parts.map((part) => part.kind)).toEqual(['block', 'block', 'block'])
    expect(parts[1]).toMatchObject({ kind: 'block', block: { type: 'tool', name: 'create_wall' } })
  })

  it('groups consecutive tools and splits on non-tool blocks', () => {
    const blocks: ContentBlock[] = [
      tool('1', 'create_wall'),
      tool('2', 'create_wall'),
      { type: 'text', text: 'mid' },
      tool('3', 'create_box'),
      tool('4', 'create_box'),
      tool('5', 'create_box'),
    ]
    const parts = groupContentBlocksForDisplay(blocks)
    expect(parts).toHaveLength(3)
    expect(parts[0]?.kind).toBe('tool_group')
    expect(parts[0]?.kind === 'tool_group' && parts[0].tools).toHaveLength(2)
    expect(parts[1]).toMatchObject({ kind: 'block', block: { type: 'text', text: 'mid' } })
    expect(parts[2]?.kind === 'tool_group' && parts[2].tools).toHaveLength(3)
  })
})

describe('groupMessageSegmentsForDisplay', () => {
  it('groups consecutive legacy tool segments', () => {
    const parts = groupMessageSegmentsForDisplay([
      { type: 'markdown', text: 'start' },
      { type: 'tool', name: 'a', result: '1', status: 'done' },
      { type: 'tool', name: 'b', result: '2', status: 'done' },
      { type: 'markdown', text: 'end' },
    ])
    expect(parts.map((part) => part.kind)).toEqual(['markdown', 'tool_group', 'markdown'])
    expect(parts[1]?.kind === 'tool_group' && parts[1].tools.map((tool) => tool.name)).toEqual([
      'a',
      'b',
    ])
  })
})

describe('summarizeToolNameCounts', () => {
  it('collapses duplicate short names', () => {
    expect(
      summarizeToolNameCounts([
        'mcp__sketchup-mcp-server__create_wall',
        'mcp__sketchup-mcp-server__create_wall',
        'create_box',
      ]),
    ).toBe('create_wall ×2 · create_box')
  })
})
