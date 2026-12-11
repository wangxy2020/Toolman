import { useMemo, useState } from 'react'
import { IconCheck, IconChevronRight } from '../../components/icons'
import { useI18n } from '../../i18n/useI18n'
import type { ToolCallViewItem } from './group-message-tools'
import { summarizeToolNameCounts } from './group-message-tools'
import { ToolCallCard } from './ToolCallCard'

type Props = {
  tools: ToolCallViewItem[]
  /** Affects running/done title copy; group stays collapsed unless the user expands it. */
  streaming?: boolean
}

export function ToolCallGroup({ tools, streaming = false }: Props) {
  const { t } = useI18n()
  const hasRunning = tools.some((tool) => tool.status === 'running')
  const failedCount = tools.filter((tool) => tool.status === 'failed').length
  const doneCount = tools.filter((tool) => tool.status === 'done' || tool.status === 'failed').length
  const [collapsed, setCollapsed] = useState(true)

  const nameSummary = useMemo(
    () => summarizeToolNameCounts(tools.map((tool) => tool.name)),
    [tools],
  )

  if (tools.length === 0) return null

  if (tools.length === 1) {
    const only = tools[0]!
    return (
      <ToolCallCard
        name={only.name}
        arguments={only.arguments}
        result={only.result}
        status={only.status}
        defaultCollapsed
      />
    )
  }

  const active = streaming || hasRunning
  const title = active
    ? t('chat.toolGroupRunning', { done: doneCount, total: tools.length })
    : t('chat.toolGroupRan', { count: tools.length })

  return (
    <div
      className={[
        'tm-tool-group',
        collapsed ? 'tm-tool-group--collapsed' : '',
        active ? 'tm-tool-group--running' : '',
        failedCount > 0 ? 'tm-tool-group--failed' : '',
      ]
        .filter(Boolean)
        .join(' ')}
    >
      <button
        type="button"
        className="tm-tool-group-head"
        onClick={() => setCollapsed((value) => !value)}
        aria-expanded={!collapsed}
        title={collapsed ? t('chat.toolGroupExpand') : t('chat.toolGroupCollapse')}
      >
        <IconChevronRight
          className={['tm-tool-group-chevron', collapsed ? '' : 'tm-tool-group-chevron--open'].join(
            ' ',
          )}
        />
        <span className="tm-tool-group-title">{title}</span>
        {nameSummary ? <span className="tm-tool-group-names">{nameSummary}</span> : null}
        {failedCount > 0 ? (
          <span className="tm-tool-group-badge tm-tool-group-badge--failed">
            {t('chat.toolGroupFailed', { count: failedCount })}
          </span>
        ) : null}
        {!active && failedCount === 0 ? (
          <span className="tm-tool-group-badge tm-tool-group-badge--done" aria-hidden="true">
            <IconCheck size={14} />
          </span>
        ) : null}
        {active ? (
          <span className="tm-tool-group-badge tm-tool-group-badge--running">…</span>
        ) : null}
      </button>

      {!collapsed ? (
        <div className="tm-tool-group-body">
          {tools.map((tool) => (
            <ToolCallCard
              key={tool.key}
              name={tool.name}
              arguments={tool.arguments}
              result={tool.result}
              status={tool.status}
              defaultCollapsed
            />
          ))}
        </div>
      ) : null}
    </div>
  )
}
