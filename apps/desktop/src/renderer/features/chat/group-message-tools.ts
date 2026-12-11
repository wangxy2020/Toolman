import type { ContentBlock } from '@toolman/shared'
import { normalizeToolName } from './tool-display-meta'

export type ToolCallViewItem = {
  key: string
  name: string
  arguments?: string
  result: string
  status: 'done' | 'running' | 'failed'
}

export type ContentBlockRenderPart =
  | { kind: 'block'; block: ContentBlock; index: number }
  | { kind: 'tool_group'; tools: ToolCallViewItem[] }

export type SegmentRenderPart =
  | { kind: 'markdown'; text: string; index: number }
  | { kind: 'tool_group'; tools: ToolCallViewItem[] }

function toolBlockToViewItem(
  block: Extract<ContentBlock, { type: 'tool' }>,
  index: number,
): ToolCallViewItem {
  return {
    key: block.toolCallId || `tool-${index}`,
    name: block.name,
    arguments: block.arguments,
    result: block.result ?? '',
    status:
      block.status === 'running' ? 'running' : block.status === 'failed' ? 'failed' : 'done',
  }
}

/** Collapse consecutive tool blocks into groups (singletons stay as plain blocks). */
export function groupContentBlocksForDisplay(blocks: ContentBlock[]): ContentBlockRenderPart[] {
  const parts: ContentBlockRenderPart[] = []
  let index = 0

  while (index < blocks.length) {
    const block = blocks[index]!
    if (block.type !== 'tool') {
      parts.push({ kind: 'block', block, index })
      index += 1
      continue
    }

    const tools: ToolCallViewItem[] = []
    while (index < blocks.length && blocks[index]?.type === 'tool') {
      const toolBlock = blocks[index] as Extract<ContentBlock, { type: 'tool' }>
      tools.push(toolBlockToViewItem(toolBlock, index))
      index += 1
    }

    if (tools.length === 1) {
      const only = tools[0]!
      parts.push({
        kind: 'block',
        block: {
          type: 'tool',
          toolCallId: only.key,
          name: only.name,
          arguments: only.arguments,
          result: only.result,
          status: only.status,
        },
        index: index - 1,
      })
    } else {
      parts.push({ kind: 'tool_group', tools })
    }
  }

  return parts
}

/** Group consecutive legacy tool segments the same way. */
export function groupMessageSegmentsForDisplay(
  segments: Array<
    | { type: 'markdown'; text: string }
    | { type: 'tool'; name: string; arguments?: string; result: string; status: 'done' | 'running' }
  >,
): SegmentRenderPart[] {
  const parts: SegmentRenderPart[] = []
  let index = 0

  while (index < segments.length) {
    const segment = segments[index]!
    if (segment.type !== 'tool') {
      parts.push({ kind: 'markdown', text: segment.text, index })
      index += 1
      continue
    }

    const tools: ToolCallViewItem[] = []
    while (index < segments.length && segments[index]?.type === 'tool') {
      const tool = segments[index] as Extract<(typeof segments)[number], { type: 'tool' }>
      tools.push({
        key: `legacy-tool-${index}-${tool.name}`,
        name: tool.name,
        arguments: tool.arguments,
        result: tool.result,
        status: tool.status,
      })
      index += 1
    }

    parts.push({ kind: 'tool_group', tools })
  }

  return parts
}

/** Compact name summary: `create_wall ×4 · create_box ×2`. */
export function summarizeToolNameCounts(names: string[], limit = 4): string {
  const counts = new Map<string, number>()
  for (const name of names) {
    const short = normalizeToolName(name)
    counts.set(short, (counts.get(short) ?? 0) + 1)
  }

  return [...counts.entries()]
    .map(([name, count]) => (count > 1 ? `${name} ×${count}` : name))
    .slice(0, limit)
    .join(' · ')
}
