import { useEffect, useRef, useState } from 'react'
import { isTerminalTaskStatus, type AgentTask } from '@toolman/shared'
import { IconApps } from '../../components/icons'
import { HeaderIconButton } from '../../components/layout/HeaderIconButton'
import { useI18n } from '../../i18n/useI18n'
import { useLongTaskStatus } from './useLongTaskStatus'

type Props = {
  workspaceId?: string
  sessionId: string | null
  computerUseActive?: boolean
  computerUseLabel?: string
  showRunTask?: boolean
  runTaskDisabled?: boolean
  onRunTask?: () => void
}

function hasPendingToolSteps(task: AgentTask): boolean {
  return task.history.some((step) => step.status === 'pending' && step.kind === 'tool')
}

function statusLabel(task: AgentTask, locale: 'zh' | 'en'): string {
  const status = task.status
  if (status === 'pending') {
    // pending is reused for "idle before plan" and brief queue states; distinguish for UI.
    if (hasPendingToolSteps(task)) {
      return locale === 'en' ? 'Queued' : '待执行'
    }
    if (task.history.length > 0) {
      return locale === 'en' ? 'Replanning' : '待再规划'
    }
    return locale === 'en' ? 'Awaiting plan' : '待规划'
  }
  const zh: Record<string, string> = {
    planning: '规划中',
    executing: '执行中',
    reflecting: '反思中',
    retrying: '重试中',
    paused: '已暂停',
    completed: '已完成',
    failed: '失败',
    cancelled: '已取消',
  }
  const en: Record<string, string> = {
    planning: 'Planning',
    executing: 'Running',
    reflecting: 'Reflecting',
    retrying: 'Retrying',
    paused: 'Paused',
    completed: 'Completed',
    failed: 'Failed',
    cancelled: 'Cancelled',
  }
  return (locale === 'en' ? en : zh)[status] ?? status
}

function isAttentionStatus(status: AgentTask['status'] | undefined): boolean {
  // Terminal completed should not keep a persistent “live” affordance.
  return (
    status === 'failed' ||
    status === 'cancelled' ||
    status === 'planning' ||
    status === 'executing' ||
    status === 'reflecting' ||
    status === 'retrying' ||
    status === 'paused'
  )
}

export function TaskStatusMenu({
  workspaceId,
  sessionId,
  computerUseActive,
  computerUseLabel,
  showRunTask = false,
  runTaskDisabled = false,
  onRunTask,
}: Props) {
  const { t, language } = useI18n()
  const [open, setOpen] = useState(false)
  const wrapRef = useRef<HTMLDivElement>(null)
  const {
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
    failureReason,
    actionError,
    pause,
    resume,
    cancel,
    retry,
  } = useLongTaskStatus(workspaceId, sessionId)

  const renderStepList = (steps: typeof progressSteps) => (
    <ol className="tm-task-status-todos">
      {steps.map((step) => (
        <li key={step.id} data-status={step.status}>
          <span className="tm-task-status-todo-mark" aria-hidden="true">
            {step.status === 'completed'
              ? '✓'
              : step.status === 'failed'
                ? '!'
                : step.status === 'running'
                  ? '…'
                  : step.status === 'skipped'
                    ? '○'
                    : '·'}
          </span>
          {step.title}
        </li>
      ))}
    </ol>
  )

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: MouseEvent) => {
      if (!wrapRef.current?.contains(event.target as Node)) setOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  const localeTag = language.toLowerCase().startsWith('zh') ? 'zh' : 'en'
  const canPause =
    task?.status === 'planning' ||
    task?.status === 'executing' ||
    task?.status === 'reflecting' ||
    task?.status === 'retrying'
  const canResume = task?.status === 'paused'
  const canRetryFailed =
    task?.status === 'failed' || task?.status === 'cancelled' || task?.status === 'completed'
  const canAbort = Boolean(task && !isTerminalTaskStatus(task.status))
  const attention = isAttentionStatus(task?.status)
  const menuLabel = t('chat.taskStatusMenu')

  return (
    <div className="tm-task-status-menu" ref={wrapRef}>
      <HeaderIconButton
        label={menuLabel}
        active={open}
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => setOpen((value) => !value)}
      >
        <IconApps size={16} />
        {attention ? <span className="tm-task-status-menu-dot" aria-hidden="true" /> : null}
      </HeaderIconButton>

      {open ? (
        <div className="tm-task-status-panel" role="dialog" aria-label={menuLabel}>
          <div className="tm-task-status-panel-header">
            <span className="tm-task-status-panel-title">{menuLabel}</span>
            {task && visible ? (
              <span className="tm-task-status-panel-badge" data-status={task.status}>
                {statusLabel(task, localeTag)}
              </span>
            ) : (
              <span className="tm-task-status-panel-badge tm-task-status-panel-badge--idle">
                {t('chat.taskStatusIdle')}
              </span>
            )}
          </div>

          {showRunTask ? (
            <div className="tm-task-status-panel-run">
              <button
                type="button"
                className="tm-task-status-run-btn"
                disabled={runTaskDisabled || busy}
                onClick={() => {
                  onRunTask?.()
                  setOpen(false)
                }}
              >
                {t('workflowPage.runTask')}
              </button>
              {computerUseActive ? (
                <span className="tm-task-status-cu-hint">
                  {computerUseLabel ?? t('workflowPage.runningDesktop')}
                </span>
              ) : null}
            </div>
          ) : null}

          {task && visible ? (
            <div className="tm-task-status-panel-body">
              {currentStep ? (
                <p className="tm-task-status-line">
                  <span className="tm-task-status-label">{t('chat.taskStatusCurrentStep')}</span>
                  {currentStep.title}
                  {currentStep.status === 'running' ? '…' : ''}
                </p>
              ) : null}
              {criteria ? (
                <p className="tm-task-status-line" title={criteria}>
                  <span className="tm-task-status-label">{t('chat.taskStatusCriteria')}</span>
                  {criteria.length > 72 ? `${criteria.slice(0, 72)}…` : criteria}
                </p>
              ) : null}
              {lastReflection?.verdict ? (
                <p className="tm-task-status-line">
                  <span className="tm-task-status-label">{t('chat.taskStatusReflection')}</span>
                  {lastReflection.verdict}
                  {lastReflection.verdict === 'pass' ? ` · ${t('chat.taskStatusCriteriaPassed')}` : ''}
                </p>
              ) : null}
              {failureReason ? (
                <p className="tm-task-status-line tm-task-status-failure" title={failureReason}>
                  <span className="tm-task-status-label">{t('chat.taskStatusFailure')}</span>
                  {failureReason.length > 96 ? `${failureReason.slice(0, 96)}…` : failureReason}
                </p>
              ) : null}
              {actionError ? (
                <p className="tm-task-status-line tm-task-status-failure" title={actionError}>
                  {actionError}
                </p>
              ) : null}
              {computerUseActive && !showRunTask ? (
                <p className="tm-task-status-line tm-task-status-cu-hint">
                  {computerUseLabel ?? t('workflowPage.runningDesktop')}
                </p>
              ) : null}

              {laneProgress.trunkTotal > 0 || branchSteps.length > 0 ? (
                <p className="tm-task-status-line tm-task-status-lane-summary">
                  <span className="tm-task-status-label">
                    {localeTag === 'en' ? 'Lanes' : '主线/分支'}
                  </span>
                  {localeTag === 'en'
                    ? `Trunk ${laneProgress.trunkCompleted}/${laneProgress.trunkTotal}`
                    : `主线 ${laneProgress.trunkCompleted}/${laneProgress.trunkTotal}`}
                  {branchSteps.length > 0
                    ? localeTag === 'en'
                      ? ` · Branch ${branchSteps.length}`
                      : ` · 分支 ${branchSteps.length}`
                    : ''}
                </p>
              ) : null}

              {(progressSteps.length > 0 ? progressSteps : recentSteps).length > 0 ? (
                <div className="tm-task-status-progress">
                  <p className="tm-task-status-line">
                    <span className="tm-task-status-label">
                      {localeTag === 'en' ? 'Trunk' : '主线步骤'}
                    </span>
                  </p>
                  {renderStepList(progressSteps.length > 0 ? progressSteps : recentSteps)}
                </div>
              ) : null}

              {branchSteps.length > 0 ? (
                <div className="tm-task-status-progress tm-task-status-progress--branch">
                  <p className="tm-task-status-line">
                    <span className="tm-task-status-label">
                      {localeTag === 'en' ? 'Branch' : '分支步骤'}
                    </span>
                    <span className="tm-task-status-lane-hint">
                      {localeTag === 'en' ? 'suggestions / follow-ups' : '建议与追加'}
                    </span>
                  </p>
                  {renderStepList(branchSteps)}
                </div>
              ) : null}

              <div className="tm-task-status-actions">
                {canPause ? (
                  <button type="button" disabled={busy} onClick={() => void pause()}>
                    {t('chat.taskStatusPause')}
                  </button>
                ) : null}
                {canResume ? (
                  <button type="button" disabled={busy} onClick={() => void resume()}>
                    {t('chat.taskStatusResume')}
                  </button>
                ) : null}
                {canRetryFailed ? (
                  <button type="button" disabled={busy} onClick={() => void retry()}>
                    {task?.status === 'completed'
                      ? t('chat.taskStatusRetryCompleted')
                      : t('chat.taskStatusRetry')}
                  </button>
                ) : null}
                {canAbort ? (
                  <button type="button" disabled={busy} onClick={() => void cancel()}>
                    {t('chat.taskStatusAbort')}
                  </button>
                ) : null}
              </div>
            </div>
          ) : (
            <p className="tm-task-status-empty">{t('chat.taskStatusEmpty')}</p>
          )}
        </div>
      ) : null}
    </div>
  )
}
