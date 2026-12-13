import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const DOMAIN_FILES: Record<string, string> = {
  architecture: 'design_architecture.json',
  furniture: 'design_furniture.json',
  ceiling: 'design_ceiling.json',
  mep: 'design_mep.json',
  elevations: 'design_elevations.json',
}

const DOMAIN_KEYS: Record<string, string[]> = {
  architecture: ['walls', 'openings', 'spaces'],
  furniture: ['components'],
  ceiling: ['lighting', 'ceiling_zones'],
  mep: ['mep'],
  elevations: ['elevations'],
}

function isIndex(data: Record<string, unknown>): boolean {
  if (data.kind === 'design_model_index') return true
  const domains =
    data.domains && typeof data.domains === 'object'
      ? data.domains
      : data.metadata && typeof data.metadata === 'object'
        ? (data.metadata as { domains?: unknown }).domains
        : undefined
  if (!domains || typeof domains !== 'object') return false
  return !('walls' in data) && !('components' in data) && !('spaces' in data)
}

export function composeDesignModel(raw: unknown, projectRoot: string): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object') return null
  const data = { ...(raw as Record<string, unknown>) }
  if (!isIndex(data)) return data

  const metadata = data.metadata && typeof data.metadata === 'object'
    ? (data.metadata as Record<string, unknown>)
    : {}
  const domains =
    data.domains && typeof data.domains === 'object'
      ? (data.domains as Record<string, unknown>)
      : metadata.domains && typeof metadata.domains === 'object'
        ? (metadata.domains as Record<string, unknown>)
        : {}

  for (const [domain, fallback] of Object.entries(DOMAIN_FILES)) {
    const pointer = domains[domain]
    if (pointer == null || pointer === false) continue
    const relative =
      typeof pointer === 'string'
        ? pointer
        : pointer && typeof pointer === 'object' && 'file' in pointer
          ? String((pointer as { file?: unknown }).file || fallback)
          : fallback
    const path = join(projectRoot, relative)
    if (!existsSync(path)) continue
    try {
      const payload = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
      for (const key of DOMAIN_KEYS[domain] ?? []) {
        if (key in payload) data[key] = payload[key]
      }
    } catch {
      continue
    }
  }

  for (const key of ['spaces', 'components', 'lighting', 'walls', 'openings', 'mep', 'elevations']) {
    if (data[key] == null) data[key] = {}
  }
  return data
}

export function readComposedDesignModel(path: string): Record<string, unknown> | null {
  if (!existsSync(path)) return null
  try {
    return composeDesignModel(JSON.parse(readFileSync(path, 'utf8')), dirname(path))
  } catch {
    return null
  }
}

export function presentDomainFiles(model: Record<string, unknown> | null): string[] {
  if (!model) return []
  const metadata = model.metadata && typeof model.metadata === 'object'
    ? (model.metadata as { domains?: Record<string, { file?: unknown }> })
    : undefined
  const domains =
    (model.domains && typeof model.domains === 'object'
      ? (model.domains as Record<string, { file?: unknown }>)
      : metadata?.domains) ?? {}
  return Object.values(domains)
    .map((item) => (item && typeof item.file === 'string' ? item.file : ''))
    .filter(Boolean)
}
