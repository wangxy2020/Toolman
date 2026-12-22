import {
  buildModelTextFromUserBlocks,
  ContentBlockSchema,
  userBlocksHaveUnresolvedAttachments,
  type ContentBlock,
} from '@toolman/shared'
import { blocksToText } from '@toolman/db'
import {
  ProviderError,
  type ChatContentPart,
  type ChatMessage,
  providerSupportsOpenAiVision,
} from '@toolman/model-gateway'
import { getMessageRepository } from '../../db/repos'
import { getBlobDataUrl } from '../blob.service'
import { downscaleImageDataUrl } from './chat-vision-image'
import { estimateTokenCount } from './token-usage'
import type { getAssistantRow } from '../assistant.service'
import type { getProviderConfig } from '../provider.service'

/** Ordinary chat keeps a recent history window; older context relies on long-term memory. */
const DEFAULT_HISTORY_MAX_MESSAGES = 16
const DEFAULT_HISTORY_MAX_TOKENS = 6_000
const MIN_HISTORY_MESSAGES = 2

export function assertAttachmentContentResolved(
  blocks: ContentBlock[],
  mcpServerIds?: string[],
): void {
  if (!userBlocksHaveUnresolvedAttachments(blocks, { mcpServerIds })) return

  for (const block of blocks) {
    if (block.type === 'file' && (block.delivery === 'docx_tool' || block.delivery === 'excel_tool')) continue
    if (block.type === 'file' && !block.content?.trim() && !(block.visionPages && block.visionPages.length > 0)) {
      throw new Error(`附件「${block.name}」未能准备就绪，请重新发送`)
    }
    if (block.type === 'image' && !block.blobHash?.trim()) {
      throw new Error(
        `图片附件「${block.alt ?? block.path ?? '未命名'}」未能加载，请重新发送`,
      )
    }
  }
}

function buildUserChatMessage(
  userContentBlocks: ContentBlock[],
  options?: { includeImages?: boolean },
): ChatMessage | null {
  const includeImages = options?.includeImages !== false
  const images = userContentBlocks.flatMap((block) => {
    if (block.type === 'image' && block.blobHash?.trim()) {
      return [{ blobHash: block.blobHash, alt: block.alt }]
    }
    if (block.type === 'file' && block.blobHash?.trim()) {
      const name = block.name || block.path || ''
      if (/\.(png|jpe?g|gif|webp|bmp)$/i.test(name) || block.mimeType?.startsWith('image/')) {
        return [{ blobHash: block.blobHash, alt: name }]
      }
    }
    return []
  })
  const visionPageImages = userContentBlocks.flatMap((block) => {
    if (block.type !== 'file' || !block.visionPages?.length) return []
    return block.visionPages.map((page) => ({
      blobHash: page.blobHash,
      alt: `${block.name} 第${page.pageNumber}页`,
    }))
  })

  const modelText = buildModelTextFromUserBlocks(userContentBlocks)
  const visionHints = userContentBlocks
    .filter((block) => block.type === 'file' && block.visionPages && block.visionPages.length > 0)
    .map(
      (block) =>
        `附件「${block.type === 'file' ? block.name : ''}」已作为 ${block.type === 'file' ? block.visionPages!.length : 0} 页图片发送，请直接阅读图片内容作答。`,
    )

  const historyImageNote =
    !includeImages && (images.length > 0 || visionPageImages.length > 0)
      ? images.length + visionPageImages.length === 1
        ? '[用户曾发送图片，请结合对话上下文理解，不要要求重新上传。]'
        : `[用户曾发送 ${images.length + visionPageImages.length} 张图片，请结合对话上下文理解，不要要求重新上传。]`
      : ''
  const combinedText = [modelText, ...visionHints, historyImageNote].filter((part) => part.trim()).join('\n\n')
  const attachImages = includeImages

  if (!combinedText.trim() && (!attachImages || (images.length === 0 && visionPageImages.length === 0))) {
    return null
  }

  if (!attachImages || (images.length === 0 && visionPageImages.length === 0)) {
    return { role: 'user', content: combinedText }
  }

  const parts: ChatContentPart[] = []
  if (combinedText.trim()) {
    parts.push({ type: 'text', text: combinedText })
  }

  for (const image of images) {
    if (!image.blobHash?.trim()) continue
    parts.push({
      type: 'image_url',
      image_url: { url: getBlobDataUrl(image.blobHash) },
    })
  }

  for (const page of visionPageImages) {
    parts.push({
      type: 'image_url',
      image_url: { url: getBlobDataUrl(page.blobHash) },
    })
  }

  return { role: 'user', content: parts }
}

function chatMessageHasImages(content: ChatMessage['content']): boolean {
  return Array.isArray(content) && content.some((part) => part.type === 'image_url')
}

export function assertProviderSupportsVisionInput(
  providerConfig: ReturnType<typeof getProviderConfig>,
  model: string,
  userContentBlocks: ContentBlock[],
): void {
  if (!providerConfig || providerSupportsOpenAiVision(providerConfig, model)) return
  const userMessage = buildUserChatMessage(userContentBlocks)
  if (userMessage && chatMessageHasImages(userMessage.content)) {
    throw new ProviderError(
      '当前模型不支持图片输入。请切换到支持视觉的模型（如 deepseek-flash、gemma4:26b），或移除图片后重试。',
      false,
    )
  }
}

function buildHistoryChatMessage(blocks: ContentBlock[], role: 'user' | 'assistant'): ChatMessage | null {
  if (role === 'assistant') {
    const text = blocksToText(blocks)
    return text ? { role, content: text } : null
  }

  return buildUserChatMessage(blocks, { includeImages: false })
}

async function materializeChatImageUrls(message: ChatMessage): Promise<ChatMessage> {
  if (typeof message.content === 'string') return message
  const parts: ChatContentPart[] = []
  for (const part of message.content) {
    if (part.type !== 'image_url' || !part.image_url?.url) {
      parts.push(part)
      continue
    }
    parts.push({
      type: 'image_url',
      image_url: { url: downscaleImageDataUrl(part.image_url.url) },
    })
  }
  return { ...message, content: parts }
}

function chatMessageTextForEstimate(message: ChatMessage): string {
  if (typeof message.content === 'string') return message.content
  return message.content
    .map((part) => (part.type === 'text' ? (part.text ?? '') : ''))
    .join('\n')
}

export function selectRecentHistoryMessages(
  historyMessages: ChatMessage[],
  options?: { maxMessages?: number; maxTokens?: number; minMessages?: number },
): { kept: ChatMessage[]; omittedCount: number } {
  const maxMessages = options?.maxMessages ?? DEFAULT_HISTORY_MAX_MESSAGES
  const maxTokens = options?.maxTokens ?? DEFAULT_HISTORY_MAX_TOKENS
  const minMessages = options?.minMessages ?? MIN_HISTORY_MESSAGES

  if (historyMessages.length === 0) return { kept: [], omittedCount: 0 }

  const keptReversed: ChatMessage[] = []
  let usedTokens = 0
  for (let index = historyMessages.length - 1; index >= 0; index -= 1) {
    if (keptReversed.length >= maxMessages) break
    const message = historyMessages[index]!
    const cost = estimateTokenCount(chatMessageTextForEstimate(message))
    if (keptReversed.length >= minMessages && usedTokens + cost > maxTokens) break
    keptReversed.push(message)
    usedTokens += cost
  }

  const kept = keptReversed.reverse()
  return { kept, omittedCount: historyMessages.length - kept.length }
}

export function buildOmittedHistoryHint(omittedCount: number, memoryEnabled?: boolean): string | null {
  if (omittedCount <= 0) return null
  return memoryEnabled
    ? `注：此会话较早的 ${omittedCount} 条历史消息已省略以节省上下文；相关历史信息已由长期记忆提供，如问题涉及更早细节可提示用户补充。`
    : `注：此会话较早的 ${omittedCount} 条历史消息已省略以节省上下文；如问题涉及更早细节可提示用户补充。`
}

export async function buildChatMessages(
  sessionId: string,
  assistant: ReturnType<typeof getAssistantRow>,
  userContentBlocks: ContentBlock[],
  excludeMessageIds: string[],
  extraSystemHint?: string,
  options?: { memoryEnabled?: boolean },
): Promise<ChatMessage[]> {
  const exclude = new Set(excludeMessageIds)
  const history = getMessageRepository()
    .listCompletedRows(sessionId)
    .filter((row) => !exclude.has(row.id))

  const historyMessages: ChatMessage[] = []
  for (const msg of history) {
    const blocks = ContentBlockSchema.array().parse(JSON.parse(msg.contentBlocksJson))
    const chatMessage =
      msg.role === 'user' || msg.role === 'assistant'
        ? buildHistoryChatMessage(blocks, msg.role)
        : null
    if (chatMessage) {
      historyMessages.push(chatMessage)
    }
  }

  const { kept, omittedCount } = selectRecentHistoryMessages(historyMessages)
  const omittedHint = buildOmittedHistoryHint(omittedCount, options?.memoryEnabled)

  const chatMessages: ChatMessage[] = []
  const systemParts: string[] = []
  if (assistant?.systemPrompt) systemParts.push(assistant.systemPrompt)
  if (extraSystemHint?.trim()) systemParts.push(extraSystemHint.trim())
  if (omittedHint) systemParts.push(omittedHint)
  if (systemParts.length) {
    chatMessages.push({ role: 'system', content: systemParts.join('\n\n') })
  }

  chatMessages.push(...kept)

  const userMessage = buildUserChatMessage(userContentBlocks)
  if (userMessage) {
    chatMessages.push(await materializeChatImageUrls(userMessage))
  }

  return chatMessages
}
