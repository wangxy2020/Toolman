import { stripSocraticMachineBlocks, type ContentBlock, type Message } from '@toolman/shared'

const CONTENT_BLOCK_ORDER: Record<ContentBlock['type'], number> = {
  thinking: 0,
  kb_sources: 1,
  tool: 2,
  file: 3,
  image: 4,
  task_progress: 4.5,
  text: 5,
  docx_review_summary: 5.5,
  local_file_links: 6,
}

/** @deprecated Prefer ContentBlock type `task_progress`. Kept for legacy bubbles. */
export function isTaskProgressThinkingText(text: string): boolean {
  return /长任务已启动|· 步骤开始|· 调用工具|⏳ 长任务执行中|⏳ 执行中 ·|· 任务已启动|正在规划|规划中 ·|执行中 ·|更早 \d+ 条已省略/.test(
    text,
  )
}

function blockDisplayOrder(block: ContentBlock): number {
  // 思考过程始终在已执行工具之上（含长任务阶段日志）。
  return CONTENT_BLOCK_ORDER[block.type] ?? 99
}

/**
 * 思考过程 → 工具 → 正文。task_progress（若有）仍在工具与正文之间。
 */
export function orderContentBlocks(blocks: ContentBlock[]): ContentBlock[] {
  return blocks
    .map((block, index) => ({ block, index }))
    .sort((left, right) => {
      const order = blockDisplayOrder(left.block) - blockDisplayOrder(right.block)
      return order !== 0 ? order : left.index - right.index
    })
    .map(({ block }) => block)
}

export function getBlocksText(blocks: ContentBlock[]): string {
  return blocks
    .map((block) => {
      if (block.type === 'text') return block.text
      if (block.type === 'task_progress') return block.progress.summaryLine
      if (block.type === 'thinking') return block.text
      return ''
    })
    .filter(Boolean)
    .join('\n')
}

export function getMessageText(message: Message): string {
  return getBlocksText(message.contentBlocks)
}

/** Chat bubble / TTS / copy — hide Socratic machine fences. */
export function getUserFacingMessageText(message: Message): string {
  return stripSocraticMachineBlocks(getMessageText(message))
}

export function sanitizeAssistantTextForDisplay(text: string): string {
  const stripped = stripSocraticMachineBlocks(text)
  // Hide stray tool-success placeholders that leaked into the message body.
  if (/^(ok|okay|success|done)$/i.test(stripped.trim())) return ''
  return stripped
}

export function formatMessageTime(timestamp: number): string {
  const date = new Date(timestamp)
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  const hours = String(date.getHours()).padStart(2, '0')
  const minutes = String(date.getMinutes()).padStart(2, '0')
  return `${month}/${day} ${hours}:${minutes}`
}

/** Usage arrives while a reply is open; a finished reply without it never got any. */
function pendingUsageLabel(message: Message): string {
  return message.status === 'pending' || message.status === 'streaming' ? 'Tokens: 统计中…' : 'Tokens: 未返回用量'
}

export function formatUserTokens(message: Message): string {
  if (message.tokenUsage && message.tokenUsage.total > 0) return `Tokens: ${message.tokenUsage.total}`
  if (isTaskProgressThinkingText(getMessageText(message))) return pendingUsageLabel(message)
  const text = getMessageText(message)
  return `Tokens: ${Math.max(1, Math.ceil(text.length / 4))}`
}

export function formatAssistantTokens(message: Message): string {
  if (message.tokenUsage && message.tokenUsage.total > 0) {
    const { prompt, completion, total } = message.tokenUsage
    // Cumulative long-task totals often only fill `total`.
    if ((prompt ?? 0) > 0 || (completion ?? 0) > 0) {
      return `Tokens: ${total} ↑${prompt} ↓${completion}`
    }
    return `Tokens: ${total}`
  }
  if (isTaskProgressThinkingText(getMessageText(message))) return pendingUsageLabel(message)
  const text = getMessageText(message)
  const completion = Math.max(1, Math.ceil(text.length / 4))
  return `Tokens: ${completion} ↓${completion}`
}
