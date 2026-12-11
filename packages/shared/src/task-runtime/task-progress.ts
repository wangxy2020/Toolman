import { z } from 'zod'
import { TaskStatusSchema, TaskStepStatusSchema } from './types.js'

export const TaskProgressPhaseSchema = z.enum([
  'planning',
  'executing',
  'reflecting',
  'paused',
  'completed',
  'failed',
  'cancelled',
])
export type TaskProgressPhase = z.infer<typeof TaskProgressPhaseSchema>

export const TaskProgressStepSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  status: TaskStepStatusSchema,
})
export type TaskProgressStep = z.infer<typeof TaskProgressStepSchema>

export const TaskProgressEventSchema = z.object({
  id: z.string().min(1),
  text: z.string().min(1),
  at: z.number().int().nonnegative().optional(),
})
export type TaskProgressEvent = z.infer<typeof TaskProgressEventSchema>

/** Structured long-task progress for chat bubbles (stream + final). */
export const TaskProgressPayloadSchema = z.object({
  phase: TaskProgressPhaseSchema,
  summaryLine: z.string().min(1),
  currentStepTitle: z.string().optional(),
  steps: z.array(TaskProgressStepSchema).default([]),
  events: z.array(TaskProgressEventSchema).default([]),
  /** Optional task status for UI badges. */
  taskStatus: TaskStatusSchema.optional(),
})
export type TaskProgressPayload = z.infer<typeof TaskProgressPayloadSchema>

export function taskStatusToProgressPhase(
  status: z.infer<typeof TaskStatusSchema> | undefined,
): TaskProgressPhase {
  switch (status) {
    case 'planning':
      return 'planning'
    case 'reflecting':
      return 'reflecting'
    case 'paused':
      return 'paused'
    case 'completed':
      return 'completed'
    case 'failed':
      return 'failed'
    case 'cancelled':
      return 'cancelled'
    case 'executing':
    case 'retrying':
    case 'pending':
    default:
      return 'executing'
  }
}

export function formatTaskProgressPhaseLabel(phase: TaskProgressPhase): string {
  switch (phase) {
    case 'planning':
      return '规划中'
    case 'executing':
      return '执行中'
    case 'reflecting':
      return '验收中'
    case 'paused':
      return '已暂停'
    case 'completed':
      return '已完成'
    case 'failed':
      return '失败'
    case 'cancelled':
      return '已取消'
  }
}
