import type { AgentTask, TaskPlan } from '@toolman/shared'
import { resolveDomainAdapter } from '../domains/registry'
import {
  looksLikeDirectoryListingGoal,
  looksLikeExcelAnalysisGoal,
} from './plan-repair-goals.js'
import {
  buildDirectoryListingBashTool,
  buildExcelAnalysisBashTool,
  extractOutputFileName,
  stringifyToolArgs,
} from './plan-repair-tools.js'

type TaskPlanContext = Pick<
  AgentTask,
  'id' | 'assistantId' | 'workspaceId' | 'workspaceRoot' | 'metadata'
> & {
  goal?: string
  title?: string
}

export function buildHeuristicTaskPlan(goal: string, task?: TaskPlanContext): TaskPlan | null {
  const trimmed = goal.trim()
  if (!trimmed) return null

  // Never invent a SketchUp P1–P8 trunk when the LLM returned no tools.
  if (task?.metadata?.branchOnlyEdit === true) {
    return null
  }

  if (looksLikeExcelAnalysisGoal(trimmed)) {
    const outputPath = extractOutputFileName(
      { kind: 'output', title: trimmed, description: '' },
      trimmed,
    )
    return {
      goal: trimmed,
      summary: '系统自动补全：扫描 Excel 价格表并生成汇总 CSV',
      steps: [
        {
          kind: 'tool',
          title: '扫描 Excel 价格表并生成统计报告',
          tool: buildExcelAnalysisBashTool(outputPath),
        },
      ],
    }
  }

  if (looksLikeDirectoryListingGoal(trimmed)) {
    const outputPath = extractOutputFileName(
      { kind: 'output', title: trimmed, description: '' },
      trimmed,
    )
    return {
      goal: trimmed,
      summary: '系统自动补全：扫描工作目录并导出清单',
      steps: [
        {
          kind: 'tool',
          title: '扫描工作目录并导出清单',
          tool: buildDirectoryListingBashTool(outputPath),
        },
      ],
    }
  }

  if (/文件|目录|folder|file|list|read|write|创建|删除|修改/.test(trimmed)) {
    return {
      goal: trimmed,
      summary: '系统自动补全：列出工作目录',
      steps: [
        {
          kind: 'tool',
          title: '列出工作目录',
          tool: {
            toolName: 'fs_list',
            argsJson: stringifyToolArgs({ path: '.' }),
          },
        },
      ],
    }
  }

  return null
}

export function buildGenericFallbackPlan(goal: string): TaskPlan {
  const trimmed = goal.trim()
  return {
    goal: trimmed,
    summary: '系统自动补全：先探查工作目录',
    steps: [
      {
        kind: 'tool',
        title: '列出工作目录',
        tool: {
          toolName: 'fs_list',
          argsJson: stringifyToolArgs({ path: '.' }),
        },
      },
    ],
  }
}

export function ensureExecutableTaskPlan(plan: TaskPlan, task?: TaskPlanContext): TaskPlan {
  const adapterGoal = [plan.goal, task?.goal, task?.title].filter(Boolean).join('\n')
  const adapter = resolveDomainAdapter(adapterGoal || plan.goal, {
    workspaceRoot: task?.workspaceRoot,
  })
  const taskForAdapter = (task ?? {
    id: '00000000-0000-0000-0000-000000000000',
    workspaceId: '00000000-0000-0000-0000-000000000000',
  }) as AgentTask
  if (task?.metadata) {
    taskForAdapter.metadata = task.metadata
  }
  const repaired = adapter.repairPlan(plan, taskForAdapter)
  const hasTool = repaired.steps.some((step) => Boolean(step.tool?.toolName))
  if (hasTool) return repaired

  if (task?.metadata?.branchOnlyEdit === true) {
    // Keep the LLM plan as-is; do not inject P1–P8 or generic fs_list.
    return repaired
  }

  return buildHeuristicTaskPlan(repaired.goal, task) ?? buildGenericFallbackPlan(repaired.goal)
}
