import * as OpenCC from 'opencc-js'

/** Taiwan-phrase traditional → Mainland simplified (軟體→软件, 專案→项目). */
const toMainlandSimplified = OpenCC.Converter({ from: 'twp', to: 'cn' })

/**
 * Normalize model output to Mainland Simplified Chinese.
 * Document translation target `zh` means 简体中文 only — never leave 繁体.
 */
export function toSimplifiedChinese(text: string): string {
  const trimmed = text.trim()
  if (!trimmed) return text
  if (!/[\u4e00-\u9fff]/.test(trimmed)) return text
  return toMainlandSimplified(text)
}
