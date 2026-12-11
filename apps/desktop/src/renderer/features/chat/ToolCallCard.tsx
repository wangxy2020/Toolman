import { useEffect, useState } from 'react'
import { IconCheck, IconChevronRight } from '../../components/icons'
import { parseToolResult, summarizeToolResult } from './parse-tool-result'
import {
  parseToolArguments,
  resolveToolDisplayMeta,
  usesCommandStyle,
} from './tool-display-meta'
import { ToolResultView } from './ToolResultView'

interface Props {
  name: string
  arguments?: string
  result: string
  status: 'done' | 'running' | 'failed'
  defaultCollapsed?: boolean
}

function SimpleToolCard({
  name,
  arguments: argsRaw,
  result,
  status,
  defaultCollapsed,
}: Props) {
  const meta = resolveToolDisplayMeta(name)
  const args = parseToolArguments(argsRaw)
  const parsed = parseToolResult(name, result)
  const summary =
    status === 'done' && result.trim() ? summarizeToolResult(parsed, result) : null
  const detail = meta.buildCommand(args)
  // Running tools stay expanded for a one-line summary; others start collapsed.
  const [collapsed, setCollapsed] = useState(defaultCollapsed ?? true)
  useEffect(() => {
    if (status === 'running') setCollapsed(false)
    else if (defaultCollapsed !== false) setCollapsed(true)
  }, [status, defaultCollapsed])
  const hasResult = result.trim().length > 0

  return (
    <div className="tm-tool-exec">
      <div
        className={[
          'tm-tool-card',
          status === 'running' ? 'tm-tool-card--running' : '',
          collapsed ? 'tm-tool-card--collapsed' : '',
        ]
          .filter(Boolean)
          .join(' ')}
      >
        <button
          type="button"
          className="tm-tool-card-head"
          onClick={() => setCollapsed((value) => !value)}
          aria-expanded={!collapsed}
        >
          <span className="tm-tool-card-chevron" aria-hidden="true">
            {collapsed ? '▸' : '▾'}
          </span>
          <span className="tm-tool-card-icon" aria-hidden="true">
            {status === 'running' ? '⏳' : '🔧'}
          </span>
          <div className="tm-tool-card-head-main">
            <div className="tm-tool-card-title">{meta.title}</div>
            <div className="tm-tool-card-desc">{meta.description}</div>
          </div>
          <span
            className={[
              'tm-tool-card-status',
              status === 'done' ? 'tm-tool-card-status--done' : '',
              status === 'failed' ? 'tm-tool-card-status--failed' : '',
            ]
              .filter(Boolean)
              .join(' ')}
          >
            {status === 'running' ? '执行中…' : status === 'failed' ? '未生效' : '已完成'}
          </span>
        </button>

        {!collapsed && (
          <div className="tm-tool-card-body">
            {detail ? (
              <div className="tm-tool-section">
                <div className="tm-tool-section-label">操作</div>
                <div className="tm-tool-section-detail">{detail}</div>
              </div>
            ) : null}
            <div className="tm-tool-section">
              <div className="tm-tool-section-label">输出</div>
              <div className="tm-tool-section-output">
                {hasResult ? (
                  <ToolResultView toolName={name} result={result} />
                ) : (
                  <div className="tm-tool-card-empty">
                    {status === 'running' ? '等待工具返回…' : '无输出'}
                  </div>
                )}
              </div>
            </div>
          </div>
        )}
      </div>

      {summary ? <p className="tm-tool-exec-summary">{summary}</p> : null}
    </div>
  )
}

function CommandStatus({ status }: { status: 'done' | 'running' | 'failed' }) {
  if (status === 'running') {
    return <span className="tm-tool-card-status">执行中…</span>
  }
  if (status === 'failed') {
    return <span className="tm-tool-card-status tm-tool-card-status--failed">未生效</span>
  }
  return (
    <span className="tm-tool-card-status tm-tool-card-status--done">
      <span>已完成</span>
      <IconCheck size={14} className="tm-tool-card-check" />
    </span>
  )
}

function CommandHeader({
  title,
  description,
  status,
  collapsed,
}: {
  title: string
  description: string
  status: 'done' | 'running' | 'failed'
  collapsed: boolean
}) {
  return (
    <div className="tm-tool-card-head-top">
      <span className="tm-tool-card-terminal" aria-hidden="true">
        &gt;_
      </span>
      <span className="tm-tool-card-title">{title}</span>
      <span className="tm-tool-card-desc">{description}</span>
      <CommandStatus status={status} />
      <span className="tm-tool-card-fold" aria-hidden="true">
        <IconChevronRight size={14} open={!collapsed} />
      </span>
    </div>
  )
}

function CommandToolCard({ name, arguments: argsRaw, result, status, defaultCollapsed }: Props) {
  const meta = resolveToolDisplayMeta(name)
  const args = parseToolArguments(argsRaw)
  const command = meta.buildCommand(args)
  const parsed = parseToolResult(name, result)
  const summary =
    status === 'done' && result.trim()
      ? summarizeToolResult(parsed, result)
      : null
  // Command cards expand while running for a live summary.
  const [collapsed, setCollapsed] = useState(defaultCollapsed ?? true)
  useEffect(() => {
    if (status === 'running') setCollapsed(false)
    else if (defaultCollapsed !== false) setCollapsed(true)
  }, [status, defaultCollapsed])
  const hasResult = result.trim().length > 0

  return (
    <div className="tm-tool-exec">
      <div
        className={[
          'tm-tool-card',
          'tm-tool-card--command',
          status === 'running' ? 'tm-tool-card--running' : '',
          collapsed ? 'tm-tool-card--collapsed' : 'tm-tool-card--expanded',
        ]
          .filter(Boolean)
          .join(' ')}
      >
        <button
          type="button"
          className="tm-tool-card-head tm-tool-card-head--command"
          onClick={() => setCollapsed((value) => !value)}
          aria-expanded={!collapsed}
        >
          <CommandHeader
            title={meta.title}
            description={meta.description}
            status={status}
            collapsed={collapsed}
          />
        </button>

        {!collapsed && (
          <div className="tm-tool-card-body tm-tool-card-body--command">
            <div className="tm-tool-section">
              <div className="tm-tool-section-label">命令</div>
              <pre className="tm-tool-section-code">{command || name}</pre>
            </div>
            <div className="tm-tool-section">
              <div className="tm-tool-section-label">输出</div>
              <div className="tm-tool-section-output">
                {hasResult ? (
                  <ToolResultView toolName={name} result={result} />
                ) : (
                  <div className="tm-tool-card-empty">
                    {status === 'running' ? '等待工具返回…' : '无输出'}
                  </div>
                )}
              </div>
            </div>
          </div>
        )}
      </div>

      {summary ? <p className="tm-tool-exec-summary">{summary}</p> : null}
    </div>
  )
}

export function ToolCallCard(props: Props) {
  if (usesCommandStyle(props.name)) {
    return <CommandToolCard {...props} />
  }
  return <SimpleToolCard {...props} />
}
