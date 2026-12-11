import { useEffect, useState } from 'react'
import type { TaskProgressPayload } from '@toolman/shared'
import { formatTaskProgressPhaseLabel } from '@toolman/shared'
import { IconChevronRight } from '../../components/icons'

function stepMark(status: TaskProgressPayload['steps'][number]['status']): string {
  switch (status) {
    case 'completed':
      return '✓'
    case 'failed':
      return '✗'
    case 'skipped':
      return '○'
    case 'running':
      return '…'
    default:
      return '·'
  }
}

interface Props {
  progress: TaskProgressPayload
  active?: boolean
  defaultExpanded?: boolean
}

export function TaskProgressBlock({
  progress,
  active = false,
  defaultExpanded = true,
}: Props) {
  const [collapsed, setCollapsed] = useState(!defaultExpanded)

  useEffect(() => {
    if (active) setCollapsed(false)
  }, [active])

  const phaseLabel = formatTaskProgressPhaseLabel(progress.phase)
  const events = progress.events.slice(-12)

  return (
    <div
      className={[
        'tm-task-progress-block',
        collapsed ? 'tm-task-progress-block--collapsed' : '',
        active ? 'tm-task-progress-block--active' : '',
      ]
        .filter(Boolean)
        .join(' ')}
    >
      <button
        type="button"
        className="tm-task-progress-block-head"
        onClick={() => setCollapsed((value) => !value)}
        aria-expanded={!collapsed}
      >
        <IconChevronRight
          className={[
            'tm-thinking-block-chevron',
            collapsed ? '' : 'tm-thinking-block-chevron--open',
          ].join(' ')}
        />
        <span className="tm-task-progress-block-title">任务进度</span>
        <span className="tm-task-progress-block-phase">{phaseLabel}</span>
        {progress.currentStepTitle ? (
          <span className="tm-task-progress-block-current">{progress.currentStepTitle}</span>
        ) : null}
      </button>
      {!collapsed ? (
        <div className="tm-task-progress-block-body">
          <p className="tm-task-progress-block-summary">{progress.summaryLine}</p>
          {progress.steps.length > 0 ? (
            <ul className="tm-task-progress-block-steps">
              {progress.steps.map((step) => (
                <li key={step.id} data-status={step.status}>
                  <span aria-hidden="true">{stepMark(step.status)}</span> {step.title}
                </li>
              ))}
            </ul>
          ) : null}
          {events.length > 0 ? (
            <pre className="tm-task-progress-block-events">
              {events.map((event) => event.text).join('\n')}
            </pre>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
