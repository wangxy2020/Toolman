import type { Message } from '@toolman/shared'

/** Fixed accounting cost for one vision image (base64 must not be counted as text/4). */
export const IMAGE_DATA_URL_TOKEN_COST = 256
const IMAGE_DATA_URL_RE = /data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=\s]+/gi

/**
 * Rough token estimate for mixed CN/EN agent prompts (not billed usage).
 * Data-URL images are charged a flat cost so screenshots cannot inflate usage by 10^5.
 */
export function estimateTokenCount(text: string): number {
  if (!text) return 0
  let images = 0
  const withoutImages = text.replace(IMAGE_DATA_URL_RE, () => {
    images += 1
    return ''
  })
  // Latin ≈ 4 chars/token; CJK often ≈ 1.5–2 chars/token. Use a blended heuristic.
  const cjk = (withoutImages.match(/[\u3400-\u9fff]/g) ?? []).join('').length
  const rest = Math.max(0, withoutImages.length - cjk)
  const textTokens = Math.ceil(cjk / 1.8) + Math.ceil(rest / 4)
  return Math.max(1, textTokens + images * IMAGE_DATA_URL_TOKEN_COST)
}

export function estimateTokenUsage(
  promptText: string,
  completionText: string,
): NonNullable<Message['tokenUsage']> {
  const prompt = estimateTokenCount(promptText)
  const completion = Math.max(completionText ? estimateTokenCount(completionText) : 0, completionText ? 1 : 0)
  return { prompt, completion, total: prompt + completion }
}
