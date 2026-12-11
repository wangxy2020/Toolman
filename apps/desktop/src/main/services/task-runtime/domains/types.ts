import type {
  AgentTask,
  TaskPlan,
  TaskStepRecord,
} from '@toolman/shared'

export type DomainAdapterContext = {
  hasSketchUpMcp?: boolean
  workspaceRoot?: string
}

export type DomainOutcome = {
  digest: string
  body: string
}

export type LongTaskDomainAdapter = {
  id: string
  match(goal: string, ctx?: DomainAdapterContext): boolean
  buildGoal?(userText: string, priorAssistantText?: string | null): string
  reuseSessionTask: boolean
  repairPlan(plan: TaskPlan, task: AgentTask): TaskPlan
  mergeHistoryOnRetry?(
    task: AgentTask,
    plan: TaskPlan,
    priorHistory: TaskStepRecord[],
  ): TaskStepRecord[]
  formatOutcome?(task: AgentTask): DomainOutcome | null
  softSkipStep?(step: TaskStepRecord, error: string): boolean
  orchestrationProfile?: { reflectAfterBatch: boolean }
}
