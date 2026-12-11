import { useCallback, useEffect, useRef, useState } from 'react'
import {
  IpcChannel,
  displayTaskToolSteps,
  isActiveTaskStatus,
  isTerminalTaskStatus,
  summarizeTaskLaneProgress,
  type AgentTask,
  type MessageStreamEvent,
  type TaskEvent,
} from '@toolman/shared'
import { getSessionLongTask } from './long-task-ensure'

function readFailureReason(task: AgentTask | null): string | null {
  if (!task || task.status !== 'failed') return null
  const meta = task.metadata ?? {}
  const candidates = [
    meta.orchestratorFailureReason,
    meta.stageGateFailureReason,
    meta.executorFailureReason,
  ]
  for (const value of candidates) {
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  const reflection = meta.lastReflection
  if (reflection && typeof reflection === 'object' && !Array.isArray(reflection)) {
    const reason = (reflection as { reason?: unknown }).reason
    if (typeof reason === 'string' && reason.trim()) return reason.trim()
  }
  const failedStep = [...task.history].reverse().find((step) => step.status === 'failed' && step.error)
  return failedStep?.error?.trim() || null
}

function taskSnapshotKey(task: AgentTask | null): string {
  if (!task) return ''
  const stepSig = task.history
    .map((step) => `${step.id}:${step.status}:${step.retryCount}`)
    .join(',')
  const fail =
    typeof task.metadata?.orchestratorFailureReason === 'string'
      ? task.metadata.orchestratorFailureReason
      : ''
  const reflection =
    task.metadata?.lastReflection && typeof task.metadata.lastReflection === 'object'
      ? JSON.stringify(task.metadata.lastReflection)
      : ''
  return `${task.id}|${task.status}|${task.updatedAt}|${task.currentStepId ?? ''}|${stepSig}|${fail}|${reflection}`
}

function asTask(data: unknown): AgentTask | null {
  if (!data || typeof data !== 'object') return null
  const record = data as Partial<AgentTask>
  if (typeof record.id !== 'string' || typeof record.title !== 'string') return null
  return data as AgentTask
}

async function fetchTaskById(taskId: string): Promise<AgentTask | null> {
  const result = await window.api.invoke(IpcChannel.TaskGet, { taskId })
  if (!result.ok) return null
  return asTask(result.data)
}

export function useLongTaskStatus(workspaceId: string | undefined, sessionId: string | null) {
  const [task, setTask] = useState<AgentTask | null>(null)
  const [busy, setBusy] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const taskRef = useRef<AgentTask | null>(null)
  const followedTaskIdRef = useRef<string | null>(null)
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const snapshotRef = useRef('')
  const requestSeqRef = useRef(0)

  const applyTask = useCallback((next: AgentTask | null) => {
    const key = taskSnapshotKey(next)
    if (key === snapshotRef.current) return
    snapshotRef.current = key
    taskRef.current = next
    if (next?.id) followedTaskIdRef.current = next.id
    setTask(next)
  }, [])

  const refresh = useCallback(async () => {
    if (!workspaceId || !sessionId) {
      applyTask(null)
      followedTaskIdRef.current = null
      return
    }

    const seq = ++requestSeqRef.current
    const followedId = followedTaskIdRef.current ?? taskRef.current?.id ?? null

    // Prefer the followed task id so completion still updates after session unbind.
    let next: AgentTask | null = null
    if (followedId) {
      next = await fetchTaskById(followedId)
    }
    if (!next) {
      next = await getSessionLongTask(workspaceId, sessionId)
    }
    if (seq !== requestSeqRef.current) return
    applyTask(next)
  }, [workspaceId, sessionId, applyTask])

  const scheduleRefresh = useCallback(
    (immediate = false) => {
      if (immediate) {
        if (refreshTimerRef.current) {
          clearTimeout(refreshTimerRef.current)
          refreshTimerRef.current = null
        }
        void refresh()
        return
      }
      if (refreshTimerRef.current) return
      refreshTimerRef.current = setTimeout(() => {
        refreshTimerRef.current = null
        void refresh()
      }, 200)
    },
    [refresh],
  )

  useEffect(() => {
    followedTaskIdRef.current = null
    snapshotRef.current = ''
    void refresh()
    if (!sessionId) return

    const timer = window.setInterval(() => {
      const current = taskRef.current
      // Keep a light poll while active; one more cycle is harmless near completion.
      if (!current || isTerminalTaskStatus(current.status)) return
      void refresh()
    }, 1500)

    const unsubscribeTask = window.api.subscribe(IpcChannel.TaskStream, (payload) => {
      const event = payload as TaskEvent
      if (!event || typeof event !== 'object' || typeof event.taskId !== 'string') return

      const followed = followedTaskIdRef.current
      if (followed && event.taskId !== followed) return
      if (!followed) followedTaskIdRef.current = event.taskId

      // Completion / pause / resume must refresh immediately so the header badge catches up.
      if (
        event.type === 'task.finished' ||
        event.type === 'task.paused' ||
        event.type === 'task.resumed' ||
        event.type === 'task.started'
      ) {
        scheduleRefresh(true)
        return
      }
      scheduleRefresh(false)
    })

    // Chat turn finished (L2 message.done) — sync header even if a task event was missed.
    const unsubscribeMessage = window.api.subscribe(IpcChannel.MessageStream, (payload) => {
      const event = payload as MessageStreamEvent
      if (!event || typeof event !== 'object') return
      if (event.type !== 'message.done' && event.type !== 'message.error') return
      if (event.sessionId !== sessionId) return
      if (!followedTaskIdRef.current && !taskRef.current) return
      scheduleRefresh(true)
    })

    return () => {
      window.clearInterval(timer)
      if (refreshTimerRef.current) {
        clearTimeout(refreshTimerRef.current)
        refreshTimerRef.current = null
      }
      unsubscribeTask()
      unsubscribeMessage()
    }
  }, [refresh, scheduleRefresh, sessionId, workspaceId])

  const control = useCallback(
    async (action: 'pause' | 'resume' | 'cancel' | 'retry') => {
      if (!taskRef.current?.id) return
      setBusy(true)
      setActionError(null)
      try {
        const result = await window.api.invoke(IpcChannel.TaskControl, {
          taskId: taskRef.current.id,
          action,
        })
        if (!result.ok) {
          setActionError(result.error.message)
          return
        }
        await refresh()
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        setActionError(message)
      } finally {
        setBusy(false)
      }
    },
    [refresh],
  )

  const pause = useCallback(async () => {
    await control('pause')
  }, [control])

  const resume = useCallback(async () => {
    await control('resume')
  }, [control])

  const cancel = useCallback(async () => {
    await control('cancel')
  }, [control])

  const retry = useCallback(async () => {
    await control('retry')
  }, [control])

  const laneProgress = task
    ? summarizeTaskLaneProgress(task)
    : {
        trunkSteps: [] as ReturnType<typeof displayTaskToolSteps>,
        branchSteps: [] as ReturnType<typeof displayTaskToolSteps>,
        trunkCompleted: 0,
        trunkTotal: 0,
        branchOpen: 0,
      }
  // Prefer trunk checklist in the popup; fall back to flat display for legacy tasks.
  const progressSteps =
    laneProgress.trunkSteps.length > 0
      ? laneProgress.trunkSteps
      : task
        ? displayTaskToolSteps(task)
        : []
  const branchSteps = laneProgress.branchSteps

  const currentStep =
    (task?.currentStepId
      ? [...progressSteps, ...branchSteps].find((step) => step.id === task.currentStepId)
      : undefined) ??
    [...progressSteps, ...branchSteps].find((step) => step.status === 'running') ??
    [...progressSteps, ...branchSteps].find((step) => step.status === 'pending') ??
    task?.history.find((step) => step.id === task.currentStepId) ??
    null

  const recentSteps = progressSteps.slice(-12)
  const criteria =
    typeof task?.metadata?.completionCriteria === 'string'
      ? task.metadata.completionCriteria
      : null
  const lastReflection =
    task?.metadata?.lastReflection && typeof task.metadata.lastReflection === 'object'
      ? (task.metadata.lastReflection as { verdict?: string; reason?: string })
      : null

  const visible =
    Boolean(task) &&
    (isActiveTaskStatus(task!.status) ||
      task!.status === 'paused' ||
      task!.status === 'pending' ||
      task!.status === 'completed' ||
      task!.status === 'failed' ||
      task!.status === 'cancelled')

  return {
    task,
    visible,
    busy,
    currentStep,
    recentSteps,
    progressSteps,
    branchSteps,
    laneProgress,
    criteria,
    lastReflection,
    failureReason: readFailureReason(task),
    actionError,
    pause,
    resume,
    cancel,
    retry,
    refresh,
  }
}
