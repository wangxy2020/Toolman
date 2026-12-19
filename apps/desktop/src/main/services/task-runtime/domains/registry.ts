import type { AgentTask } from '@toolman/shared'

import { taskUsesSketchUpAgent } from '../agent-loop/agent-route'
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

/** SketchUp is chosen by the assistant's tools; the others still match their goal text. */
export function resolveTaskDomainAdapter(
  task: Pick<AgentTask, 'goal' | 'title' | 'assistantId' | 'workspaceId' | 'metadata'>,
): LongTaskDomainAdapter {
  return resolveDomainAdapter(task.goal?.trim() || task.title, { hasSketchUpMcp: taskUsesSketchUpAgent(task) })
}

