import { RECIPE_TOOL_NAMES } from './recipe-tool-names'

const READ_ONLY_TOOLS = new Set([
  'fs_read',
  'fs_list',
  RECIPE_TOOL_NAMES.readModel,
  RECIPE_TOOL_NAMES.viewImage,
  RECIPE_TOOL_NAMES.readSkill,
])
/** SketchUp MCP queries that only read the scene. */
const SCENE_READ_RE = /(?:^|__)(?:query_|resolve_|get_|list_)[a-z_]+$/

export function isReadOnlyTool(name: string): boolean {
  return READ_ONLY_TOOLS.has(name) || SCENE_READ_RE.test(name)
}

/** A larger `limit` on the same query returns the same rows once the first call was complete. */
function readKey(call: { name: string; arguments?: string }): string {
  try {
    const args = JSON.parse(call.arguments || '{}') as Record<string, unknown>
    if (args && typeof args === 'object' && !Array.isArray(args)) {
      const { limit: _limit, ...rest } = args
      return `${call.name}:${JSON.stringify(rest, Object.keys(rest).sort())}`
    }
  } catch {
    // fall through to the raw text
  }
  return `${call.name}:${(call.arguments ?? '').replace(/\s+/g, '')}`
}

/**
 * Counts read-only rounds that bring nothing new. New reads are progress; only
 * a round whose every call repeats an earlier read since the last non-read tool counts.
 */
export function createRepeatedReadTracker() {
  let seen = new Set<string>()
  let repeatedRounds = 0
  return {
    observe(calls: ReadonlyArray<{ name: string; arguments?: string }>): number {
      if (calls.length === 0) return repeatedRounds
      if (!calls.every((call) => isReadOnlyTool(call.name))) {
        seen = new Set()
        repeatedRounds = 0
        return repeatedRounds
      }
      const keys = calls.map(readKey)
      const allRepeated = keys.every((key) => seen.has(key))
      for (const key of keys) seen.add(key)
      repeatedRounds = allRepeated ? repeatedRounds + 1 : 0
      return repeatedRounds
    },
  }
}
