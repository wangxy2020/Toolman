import type { AgentTask, TaskPlan } from '@toolman/shared'

import {
  looksLikeDirectoryListingGoal,
  looksLikeExcelAnalysisGoal,
} from '../planner/plan-repair-goals.js'
import { repairTaskPlan } from '../planner/plan-repair-collapse.js'
import type { LongTaskDomainAdapter } from './types'

export const excelDirectoryDomainAdapter: LongTaskDomainAdapter = {
  id: 'excel-directory',
  match(goal: string) {
    return looksLikeExcelAnalysisGoal(goal) || looksLikeDirectoryListingGoal(goal)
  },
  reuseSessionTask: true,
  repairPlan(plan: TaskPlan, task: AgentTask): TaskPlan {
    return repairTaskPlan(plan, task)
  },
  orchestrationProfile: { reflectAfterBatch: true },
}
