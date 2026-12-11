import type {
  AgentTask,
  TaskEvent,
  TaskProgressEvent,
  TaskProgressPayload,
  TaskProgressPhase,
  TaskProgressStep,
} from '@toolman/shared'
import {
  formatTaskProgressPhaseLabel,
  taskStatusToProgressPhase,
} from '@toolman/shared'

import { displayTaskToolSteps } from '@toolman/shared'

import { localizeTaskFailureReason } from './chat-task-send-helpers'

const MAX_EVENTS = 40

export function formatTaskEventThinkingLine(event: TaskEvent): string | null {
  switch (event.type) {
    case 'task.started':
      return `· 任务已启动：${event.title}`
    case 'task.step.started':
      return `· 步骤开始：${event.stepTitle}`
    case 'task.tool.started':
      return `· 调用工具：${event.toolName}`
    case 'task.tool.finished':
      return event.success
        ? `· 工具完成：${event.toolName}`
        : `· 工具失败：${event.toolName}${
            event.error ? `（${localizeTaskFailureReason(event.error)}）` : ''
          }`
    case 'task.retry':
      return `· 重试第 ${event.retryCount} 次${
        event.reason ? `：${localizeTaskFailureReason(event.reason)}` : ''
      }`
    case 'task.checkpoint':
      return `· 已保存检查点`
    case 'task.reflection': {
      const verdict = String(event.verdict)
      const verdictLabel =
        verdict === 'pass'
          ? '通过'
          : verdict === 'fail'
            ? '未通过'
            : verdict === 'continue'
              ? '继续'
              : '需重规划'
      return event.summary
        ? `· 反思${verdictLabel}：${event.summary}`
        : `· 反思${verdictLabel}`
    }
    case 'task.artifact.created':
      return `· 生成产物：${event.name}`
    case 'task.paused':
      return '· 任务已暂停'
    case 'task.resumed':
      return '· 任务已恢复'
    case 'task.finished':
      return event.status === 'completed'
        ? '· 任务已完成'
        : event.status === 'cancelled'
          ? '· 任务已取消'
          : '· 任务失败'
    default:
      return null
  }
}

export function stepsFromTaskHistory(task: AgentTask): TaskProgressStep[] {
  return displayTaskToolSteps(task).map((step) => ({
    id: step.id,
    title: step.title,
    status: step.status,
  }))
}

export function buildTaskProgressPayload(options: {
  task?: AgentTask | null
  phase?: TaskProgressPhase
  events: TaskProgressEvent[]
  summaryLine?: string
  currentStepTitle?: string
}): TaskProgressPayload {
  const task = options.task
  const phase =
    options.phase ??
    (task ? taskStatusToProgressPhase(task.status) : 'executing')
  const steps = task ? stepsFromTaskHistory(task) : []
  const running = steps.find((step) => step.status === 'running')
  const summaryLine =
    options.summaryLine ??
    (options.currentStepTitle
      ? `${formatTaskProgressPhaseLabel(phase)} · ${options.currentStepTitle}`
      : running
        ? `${formatTaskProgressPhaseLabel(phase)} · ${running.title}`
        : `⏳ ${formatTaskProgressPhaseLabel(phase)}`)

  return {
    phase,
    summaryLine,
    currentStepTitle: options.currentStepTitle ?? running?.title,
    steps,
    events: options.events.slice(-MAX_EVENTS),
    taskStatus: task?.status,
  }
}

export function eventLineToProgressEvent(
  event: TaskEvent,
  sequence: number,
): TaskProgressEvent | null {
  const text = formatTaskEventThinkingLine(event)
  if (!text) return null
  return {
    id: `evt-${sequence}`,
    text,
    at: Date.now(),
  }
}
