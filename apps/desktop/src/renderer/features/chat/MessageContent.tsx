import type { ContentBlock } from '@toolman/shared'
import type { MessageSettings } from './message-settings'
import { MessageImageBlock } from './MessageImageBlock'
import { MessageMarkdown } from './MessageMarkdown'
import { parseMessageSegments } from './parse-message-content'
import { ToolCallCard } from './ToolCallCard'
import { ToolCallGroup } from './ToolCallGroup'
import { StreamingPlaceholder } from './StreamingPlaceholder'
import { ThinkingBlock } from './ThinkingBlock'
import { KnowledgeSourcesBlock } from './KnowledgeSourcesBlock'
import { LocalFileLinksBlock } from './LocalFileLinksBlock'
import { DocxReviewSummaryBlock } from './DocxReviewSummaryBlock'
import { hasStructuredBlocks } from './apply-stream-delta'
import {
  groupContentBlocksForDisplay,
  groupMessageSegmentsForDisplay,
} from './group-message-tools'
import {
  getBlocksText,
  isTaskProgressThinkingText,
  orderContentBlocks,
  sanitizeAssistantTextForDisplay,
} from './message-utils'
import { useThinkingMetrics } from './useThinkingMetrics'

interface Props {
  contentBlocks: ContentBlock[]
  streaming: boolean
  settings: MessageSettings
}

export function MessageContent({ contentBlocks, streaming, settings }: Props) {
  // Task progress UI belongs in the header TaskStatusMenu — never render bubble task_progress panels.
  const visibleBlocks = contentBlocks.filter((block) => block.type !== 'task_progress')
  const orderedBlocks = orderContentBlocks(visibleBlocks)
  const text = sanitizeAssistantTextForDisplay(getBlocksText(orderedBlocks))
  const structured = hasStructuredBlocks(orderedBlocks)
  const { active: thinkingActive, durationSeconds: liveDurationSeconds } = useThinkingMetrics(
    streaming,
    orderedBlocks,
  )
  const hasVisibleContent =
    text.trim().length > 0 ||
    orderedBlocks.some(
      (block) =>
        block.type === 'image' ||
        block.type === 'local_file_links' ||
        block.type === 'docx_review_summary' ||
        block.type === 'thinking' ||
        block.type === 'tool',
    )

  if (!structured && !hasVisibleContent) {
    if (streaming) return <StreamingPlaceholder />
    return null
  }

  if (structured) {
    const hasRunningTool = orderedBlocks.some(
      (block) => block.type === 'tool' && block.status === 'running',
    )
    const parts = groupContentBlocksForDisplay(orderedBlocks)

    return (
      <div className="tm-message-content">
        {parts.map((part, partIndex) => {
          if (part.kind === 'tool_group') {
            return (
              <ToolCallGroup
                key={`tool-group-${part.tools[0]?.key ?? partIndex}`}
                tools={part.tools}
                streaming={streaming}
              />
            )
          }

          const { block, index } = part

          if (block.type === 'thinking') {
            const storedDuration = block.durationSeconds ?? 0
            const displayDuration = Math.max(storedDuration, liveDurationSeconds)
            return (
              <ThinkingBlock
                key={`thinking-${index}`}
                text={block.text}
                defaultCollapsed={settings.autoCollapseThinking}
                preferExpanded={false}
                title="思考过程"
                active={thinkingActive}
                durationSeconds={displayDuration}
              />
            )
          }

          if (block.type === 'tool') {
            const running = block.status === 'running'
            return (
              <ToolCallCard
                key={`tool-${block.toolCallId}`}
                name={block.name}
                arguments={block.arguments}
                result={block.result ?? ''}
                status={
                  running ? 'running' : block.status === 'failed' ? 'failed' : 'done'
                }
                defaultCollapsed={!running}
              />
            )
          }

          if (block.type === 'kb_sources') {
            return <KnowledgeSourcesBlock key={`kb-sources-${index}`} sources={block.sources} />
          }

          if (block.type === 'image') {
            if (!block.blobHash?.trim()) return null
            return (
              <MessageImageBlock
                key={`image-${block.blobHash}-${index}`}
                blobHash={block.blobHash}
                mimeType={block.mimeType}
                alt={block.alt}
              />
            )
          }

          if (block.type === 'text' && block.text.trim()) {
            const displayText = sanitizeAssistantTextForDisplay(block.text)
            if (!displayText.trim()) return null
            // Streaming status copy duplicates thinking — hide when thinking already shows it.
            if (isTaskProgressThinkingText(displayText)) {
              const hasThinking = orderedBlocks.some((item) => item.type === 'thinking')
              if (hasThinking) return null
            }
            return (
              <MessageMarkdown
                key={`md-${index}`}
                text={displayText}
                settings={settings}
                sanitizeAssistant
                streaming={streaming}
              />
            )
          }

          if (block.type === 'docx_review_summary') {
            return (
              <DocxReviewSummaryBlock key={`docx-review-summary-${index}`} summary={block} />
            )
          }

          if (block.type === 'local_file_links') {
            return (
              <LocalFileLinksBlock
                key={`local-file-links-${index}`}
                title={block.title}
                paths={block.paths}
                compact={block.title === '生成的文件'}
              />
            )
          }

          return null
        })}
        {streaming &&
        !hasRunningTool &&
        text.trim() &&
        !isTaskProgressThinkingText(text) ? (
          <span className="tm-stream-cursor" aria-hidden="true" />
        ) : null}
      </div>
    )
  }

  const segments = parseMessageSegments(text, streaming)
  const parts = groupMessageSegmentsForDisplay(segments)
  const hasToolCards = parts.some((part) => part.kind === 'tool_group')

  return (
    <div className="tm-message-content">
      {parts.map((part, index) => {
        if (part.kind === 'tool_group') {
          return (
            <ToolCallGroup
              key={`legacy-tool-group-${part.tools[0]?.key ?? index}`}
              tools={part.tools}
              streaming={streaming}
            />
          )
        }

        return (
          <MessageMarkdown
            key={`md-${part.index}`}
            text={part.text}
            settings={settings}
            sanitizeAssistant
            streaming={streaming}
          />
        )
      })}
      {streaming && !hasToolCards ? <span className="tm-stream-cursor" aria-hidden="true" /> : null}
    </div>
  )
}
