import type { AgentTask } from '@toolman/shared'
import { getStoredWorkflow, listStoredWorkflows } from '../community/workflow-store.service'
import { updateAgentTaskRecord } from './store'

export type WorkflowTaskCriteria = {
  completionCriteria?: string
  deliverables?: string
  constraints?: string
  description?: string
  workflowId?: string
  workflowName?: string
}

export function findWorkflowCriteriaForSession(sessionId: string | undefined): WorkflowTaskCriteria | null {
  if (!sessionId) return null
  const match = listStoredWorkflows().find((item) => item.sessionId === sessionId)
  if (!match) return null
  return {
    completionCriteria: match.completionCriteria,
    deliverables: match.deliverables,
    constraints: match.constraints,
    description: match.description,
    workflowId: match.id,
    workflowName: match.name,
  }
}

export function findWorkflowCriteriaById(workflowId: string | undefined): WorkflowTaskCriteria | null {
  if (!workflowId) return null
  const match = getStoredWorkflow(workflowId)
  if (!match) return null
  return {
    completionCriteria: match.completionCriteria,
    deliverables: match.deliverables,
    constraints: match.constraints,
    description: match.description,
    workflowId: match.id,
    workflowName: match.name,
  }
}

export function readTaskCriteria(task: AgentTask): WorkflowTaskCriteria {
  const meta = task.metadata ?? {}
  return {
    completionCriteria:
      typeof meta.completionCriteria === 'string' ? meta.completionCriteria : undefined,
    deliverables: typeof meta.deliverables === 'string' ? meta.deliverables : undefined,
    constraints: typeof meta.constraints === 'string' ? meta.constraints : undefined,
    description: typeof meta.workflowDescription === 'string' ? meta.workflowDescription : undefined,
    workflowId: typeof meta.workflowId === 'string' ? meta.workflowId : undefined,
    workflowName: typeof meta.workflowName === 'string' ? meta.workflowName : undefined,
  }
}

/** Sync automation workflow fields onto the L2 task metadata before plan/reflect. */
export function syncWorkflowCriteriaOntoTask(task: AgentTask): AgentTask {
  const fromSession = findWorkflowCriteriaForSession(task.sessionId)
  const fromMetaId = findWorkflowCriteriaById(
    typeof task.metadata?.workflowId === 'string' ? task.metadata.workflowId : undefined,
  )
  const criteria = fromSession ?? fromMetaId
  if (!criteria) return task

  const prev = readTaskCriteria(task)
  const nextMeta = {
    ...task.metadata,
    ...(criteria.workflowId ? { workflowId: criteria.workflowId } : {}),
    ...(criteria.workflowName ? { workflowName: criteria.workflowName } : {}),
    ...(criteria.completionCriteria
      ? { completionCriteria: criteria.completionCriteria }
      : {}),
    ...(criteria.deliverables ? { deliverables: criteria.deliverables } : {}),
    ...(criteria.constraints ? { constraints: criteria.constraints } : {}),
    ...(criteria.description ? { workflowDescription: criteria.description } : {}),
  }

  const unchanged =
    prev.completionCriteria === criteria.completionCriteria &&
    prev.deliverables === criteria.deliverables &&
    prev.constraints === criteria.constraints &&
    prev.workflowId === criteria.workflowId

  if (unchanged && Object.keys(nextMeta).length === Object.keys(task.metadata ?? {}).length) {
    return task
  }

  const notesParts = [
    criteria.description ? `任务描述：${criteria.description}` : null,
    criteria.completionCriteria ? `完成标准：${criteria.completionCriteria}` : null,
    criteria.deliverables ? `交付物：${criteria.deliverables}` : null,
    criteria.constraints ? `约束条件：${criteria.constraints}` : null,
  ].filter(Boolean)

  return updateAgentTaskRecord(task.id, {
    metadata: nextMeta,
    notes: notesParts.length > 0 ? notesParts.join('\n') : task.notes,
  })
}

export function formatCriteriaForPrompt(criteria: WorkflowTaskCriteria): string | null {
  const lines = [
    criteria.workflowName ? `自动化任务：${criteria.workflowName}` : null,
    criteria.description ? `描述：${criteria.description}` : null,
    criteria.completionCriteria ? `完成标准（必须满足才可 pass）：${criteria.completionCriteria}` : null,
    criteria.deliverables ? `交付物：${criteria.deliverables}` : null,
    criteria.constraints ? `约束条件：${criteria.constraints}` : null,
  ].filter(Boolean)
  return lines.length > 0 ? lines.join('\n') : null
}
