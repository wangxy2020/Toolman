/**
 * Lenient tool argsJson parsing for LLM-authored plans.
 *
 * Models often emit nearly-JSON with: single quotes, unquoted keys/values,
 * trailing commas, path values with spaces (e.g. PLY_floor plan.dwg),
 * markdown fences, or double-encoded strings.
 */

function stripJsonFence(text: string): string {
  const trimmed = text.trim()
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)```$/i)
  return (fenced?.[1] ?? trimmed).trim()
}

function quoteUnquotedKeys(text: string): string {
  return text.replace(/([{,]\s*)([A-Za-z_][\w]*)(\s*:)/g, '$1"$2"$3')
}

function stripTrailingCommas(text: string): string {
  return text.replace(/,\s*([}\]])/g, '$1')
}

function singleQuotesToDouble(text: string): string {
  // Only rewrite when the payload looks single-quote heavy and lacks double quotes.
  if (!text.includes("'") || text.includes('"')) return text
  return text.replace(/'/g, '"')
}

/**
 * Quote bare scalar values after `:` (paths with spaces, identifiers).
 * Leaves true/false/null/numbers/objects/arrays/strings alone.
 */
function quoteBareScalars(text: string): string {
  return text.replace(
    /(:\s*)(?!"|'|true\b|false\b|null\b|-?\d|\{|\[)([^,}\]\n]+)/gi,
    (_match, colon: string, raw: string) => {
      const value = raw.trim().replace(/^['"]|['"]$/g, '')
      if (!value) return `${colon}""`
      return `${colon}${JSON.stringify(value)}`
    },
  )
}

function expandRepairCandidates(raw: string): string[] {
  const base = stripJsonFence(raw)
  if (!base) return ['{}']

  const candidates: string[] = [base]
  const push = (value: string) => {
    const next = value.trim()
    if (next && !candidates.includes(next)) candidates.push(next)
  }

  push(stripTrailingCommas(base))
  push(singleQuotesToDouble(base))
  push(quoteUnquotedKeys(base))
  push(quoteBareScalars(base))

  // Combined repairs (order matters for spaced paths like PLY_floor plan.dwg).
  push(quoteBareScalars(quoteUnquotedKeys(stripTrailingCommas(singleQuotesToDouble(base)))))
  push(quoteBareScalars(quoteUnquotedKeys(stripTrailingCommas(base))))
  push(stripTrailingCommas(quoteUnquotedKeys(quoteBareScalars(base))))

  return candidates
}

function asArgsObject(parsed: unknown): Record<string, unknown> | null {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  return parsed as Record<string, unknown>
}

/**
 * Parse tool args leniently. Always returns a plain object (possibly empty).
 * Never throws.
 */
export function parseToolArgsJsonLenient(input: unknown): Record<string, unknown> {
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    return { ...(input as Record<string, unknown>) }
  }
  if (typeof input !== 'string') return {}

  const text = input.trim()
  if (!text || text === '{}' || text === 'null') return {}

  for (const candidate of expandRepairCandidates(text)) {
    try {
      const parsed: unknown = JSON.parse(candidate)
      if (typeof parsed === 'string') {
        // Double-encoded JSON string.
        const inner = asArgsObject(JSON.parse(parsed))
        if (inner) return inner
        continue
      }
      const obj = asArgsObject(parsed)
      if (obj) return obj
    } catch {
      // try next candidate
    }
  }

  return {}
}

/**
 * Ensure argsJson is a compact, JSON.parse-able object string.
 */
export function repairToolArgsJson(input: unknown): string {
  return JSON.stringify(parseToolArgsJsonLenient(input))
}

/**
 * True when the raw string is not valid JSON object text (before repair).
 */
export function isInvalidToolArgsJson(input: string): boolean {
  const text = input.trim()
  if (!text) return false
  try {
    const parsed: unknown = JSON.parse(text)
    return !(parsed && typeof parsed === 'object' && !Array.isArray(parsed))
  } catch {
    return true
  }
}
