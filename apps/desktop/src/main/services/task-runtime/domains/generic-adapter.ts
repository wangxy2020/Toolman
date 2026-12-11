import type { AgentTask, TaskPlan } from '@toolman/shared'

import { repairTaskPlan } from '../planner/plan-repair-collapse.js'
import type { LongTaskDomainAdapter } from './types'

export const genericDomainAdapter: LongTaskDomainAdapter = {
  id: 'generic',
  match() {
    return true
  },
  reuseSessionTask: true,
  repairPlan(plan: TaskPlan, task: AgentTask): TaskPlan {
    return repairTaskPlan(plan, task)
  },
  orchestrationProfile: { reflectAfterBatch: true },
}
