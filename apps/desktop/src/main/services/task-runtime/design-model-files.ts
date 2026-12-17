import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const DOMAIN_FILES: Record<string, string> = {
  architecture: 'design_architecture.json',
  furniture: 'design_furniture.json',
  ceiling: 'design_ceiling.json',
  mep: 'design_mep.json',
  elevations: 'design_elevations.json',
  finishes: 'design_finishes.json',
  presentation: 'design_presentation.json',
}

const DOMAIN_KEYS: Record<string, string[]> = {
  architecture: ['walls', 'openings', 'spaces'],
  furniture: ['components'],
  ceiling: ['lighting', 'ceiling_zones'],
  mep: ['mep'],
  elevations: ['elevations'],
  finishes: ['finishes'],
  presentation: ['presentation'],
}

const DOMAIN_TITLES: Record<string, string> = {
  architecture: '建筑',
  furniture: '家具布置',
  ceiling: '天花布置',
  mep: '水电暖通',
  elevations: '立面/剖面',
  finishes: '材质',
  presentation: '表现',
}

const INDEX_KEYS = [
  'version',
  'project_name',
  'created_at',
  'updated_at',
  'metadata',
  'quality_flags',
  'semantic_anchors',
  'layers',
  'execution',
]

const IMPORT_SESSIONS_RELATIVE = join('.toolman', 'su', 'import_sessions.json')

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

function nonempty(value: unknown): boolean {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value as object).length > 0)
}

function domainHasContent(model: Record<string, unknown>, domain: string): boolean {
  if (domain === 'architecture') return ['walls', 'openings', 'spaces'].some((key) => nonempty(model[key]))
  if (domain === 'furniture') return nonempty(model.components)
  if (domain === 'ceiling') return nonempty(model.lighting) || nonempty(model.ceiling_zones)
  if (domain === 'mep') return nonempty(model.mep)
  if (domain === 'elevations') return nonempty(model.elevations)
  if (domain === 'finishes' || domain === 'presentation') return nonempty(model[domain])
  return false
}

function attachImportSessions(
  model: Record<string, unknown>,
  projectRoot: string,
  preferSidecar = true,
): Record<string, unknown> {
  const inline = model.import_sessions
  if (!preferSidecar && inline && typeof inline === 'object' && Object.keys(inline as object).length > 0) return model
  const path = join(projectRoot, IMPORT_SESSIONS_RELATIVE)
  if (!existsSync(path)) return model
  try {
    const payload = JSON.parse(readFileSync(path, 'utf8')) as unknown
    if (!payload || typeof payload !== 'object') return model
    const sessions = (payload as { import_sessions?: unknown }).import_sessions
    if (sessions && typeof sessions === 'object') model.import_sessions = sessions
    else model.import_sessions = payload
  } catch {
    return model
  }
  return model
}

export function composeDesignModel(raw: unknown, projectRoot: string): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object') return null
  const data = { ...(raw as Record<string, unknown>) }
  if (!isIndex(data)) return attachImportSessions(data, projectRoot, false)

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
    if (!existsSync(path)) return null
    try {
      const payload = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
      for (const key of DOMAIN_KEYS[domain] ?? []) {
        if (key in payload) data[key] = payload[key]
      }
    } catch {
      return null
    }
  }

  for (const key of ['spaces', 'components', 'lighting', 'walls', 'openings', 'mep', 'elevations', 'finishes', 'presentation']) {
    if (data[key] == null) data[key] = {}
  }
  delete data.kind
  return attachImportSessions(data, projectRoot)
}

export function readComposedDesignModel(path: string): Record<string, unknown> | null {
  if (!existsSync(path)) return null
  try {
    return composeDesignModel(JSON.parse(readFileSync(path, 'utf8')), dirname(path))
  } catch {
    return null
  }
}

/** Write the index and only the discipline files that contain data. */
export function writeSplitDesignModel(path: string, model: Record<string, unknown>): void {
  const root = dirname(path)
  const domains: Record<string, { file: string; title: string }> = {}
  for (const [domain, file] of Object.entries(DOMAIN_FILES)) {
    const domainPath = join(root, file)
    if (!domainHasContent(model, domain)) {
      if (existsSync(domainPath)) unlinkSync(domainPath)
      continue
    }
    const payload: Record<string, unknown> = {
      kind: 'design_model_domain',
      domain,
      title: DOMAIN_TITLES[domain],
      version: model.version ?? '1.0',
      project_name: model.project_name,
      updated_at: model.updated_at,
    }
    for (const key of DOMAIN_KEYS[domain] ?? []) {
      if (key in model) payload[key] = model[key]
    }
    writeFileSync(domainPath, `${JSON.stringify(payload, null, 2)}\n`)
    domains[domain] = { file, title: DOMAIN_TITLES[domain]! }
  }

  const index: Record<string, unknown> = { kind: 'design_model_index' }
  for (const key of INDEX_KEYS) {
    if (key in model) index[key] = model[key]
  }
  for (const [key, value] of Object.entries(model)) {
    if (key === 'kind' || key === 'domains' || key === 'import_sessions') continue
    if (INDEX_KEYS.includes(key)) continue
    if (Object.values(DOMAIN_KEYS).some((keys) => keys.includes(key))) continue
    index[key] = value
  }
  const metadata =
    index.metadata && typeof index.metadata === 'object'
      ? { ...(index.metadata as Record<string, unknown>), domains }
      : { domains }
  index.metadata = metadata
  index.domains = domains
  writeFileSync(path, `${JSON.stringify(index, null, 2)}\n`)

  if (model.import_sessions && typeof model.import_sessions === 'object') {
    const sessionsPath = join(root, IMPORT_SESSIONS_RELATIVE)
    mkdirSync(dirname(sessionsPath), { recursive: true })
    writeFileSync(sessionsPath, `${JSON.stringify({ import_sessions: model.import_sessions }, null, 2)}\n`)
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
