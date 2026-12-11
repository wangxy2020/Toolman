import { excelDirectoryDomainAdapter } from './excel-directory-adapter'
import { genericDomainAdapter } from './generic-adapter'
import { sketchUpDomainAdapter } from './sketchup-adapter'
import type { DomainAdapterContext, LongTaskDomainAdapter } from './types'

const ADAPTERS: LongTaskDomainAdapter[] = [
  sketchUpDomainAdapter,
  excelDirectoryDomainAdapter,
  genericDomainAdapter,
]

/** First matching adapter wins; generic is always last. */
export function resolveDomainAdapter(
  goal: string,
  ctx?: DomainAdapterContext,
): LongTaskDomainAdapter {
  const text = goal.trim()
  for (const adapter of ADAPTERS) {
    if (adapter.id === 'generic') continue
    if (adapter.match(text, ctx)) return adapter
  }
  return genericDomainAdapter
}

export function listDomainAdapters(): LongTaskDomainAdapter[] {
  return [...ADAPTERS]
}

export type { DomainAdapterContext, LongTaskDomainAdapter }
