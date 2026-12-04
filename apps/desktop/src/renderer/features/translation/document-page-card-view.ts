import type { DocumentPageState } from './document-page-types'
import { stripDocumentPageFitComment } from './document-page-fit'
import {
  hasVisibleParsePreviewBody,
  htmlDataTableToPipeMarkdown,
  prepareBlockDisplayText,
  usesRichDocumentPagePreview,
} from './translation-page-source-quality'
import { usesDenseTablePageFit } from './translation-display-table'

export type DocumentPageCardMode = 'parse' | 'translate' | 'idle'

export function resolveDocumentPageCardMode(
  parseArmed: boolean,
  translationArmed: boolean,
): DocumentPageCardMode {
  // Translate wins when both are somehow set — never keep parse preview on top of Chinese.
  if (translationArmed) return 'translate'
  if (parseArmed) return 'parse'
  return 'idle'
}

export function resolveDocumentPageCardView(
  page: DocumentPageState,
  mode: DocumentPageCardMode,
  heavyContent: boolean,
): {
  displayText: string
  showRich: boolean
  fitTable: boolean
  isTranslated: boolean
  isTranslating: boolean
} {
  const isTranslating =
    page.status === 'translating' || page.status === 'loading-source'
  const chinese = stripDocumentPageFitComment(page.translatedText)
  const parsePreview = stripDocumentPageFitComment(page.parsedMarkdown ?? '')
  const sourceText = stripDocumentPageFitComment(page.sourceText)

  // Translate mode / finished page (when not explicitly viewing parse): show Chinese.
  const showChinese =
    Boolean(chinese) &&
    page.status === 'done' &&
    mode !== 'parse'

  if (showChinese) {
    const displayText = prepareBlockDisplayText(chinese)
    return {
      displayText,
      showRich: false,
      // Letter pages with a small claim table keep prose 字号.
      fitTable: usesDenseTablePageFit(displayText),
      isTranslated: true,
      isTranslating: false,
    }
  }

  // Parse preview uses the same plain/pipe text translate layouts from — not the
  // old GFM→HTML cache that put letter paragraphs into <td>.
  const previewRaw =
    mode === 'parse'
      ? (parsePreview || chinese || sourceText).trim()
      : (parsePreview || chinese).trim()
  const hasPreview = hasVisibleParsePreviewBody(chinese, parsePreview || sourceText || undefined)
  const previewMode =
    hasPreview &&
    (page.status === 'parsed' ||
      page.status === 'parsing' ||
      isTranslating ||
      page.status === 'idle' ||
      page.status === 'done' ||
      mode === 'parse')

  if (!previewMode || !previewRaw) {
    return {
      displayText: chinese,
      showRich: false,
      fitTable: false,
      isTranslated: false,
      isTranslating,
    }
  }

  // Prefer pipes so parse and translate share TranslationDocumentTranslatedText.
  // Only fall back to rich HTML when the table cannot be converted.
  const hasHtmlTable = /<table\b/i.test(previewRaw)
  const asPipes = hasHtmlTable ? htmlDataTableToPipeMarkdown(previewRaw) : ''
  const displayText = asPipes || prepareBlockDisplayText(previewRaw)
  const showRich =
    !asPipes &&
    hasHtmlTable &&
    (heavyContent || usesRichDocumentPagePreview(previewRaw))
  const fitTable = usesDenseTablePageFit(displayText, showRich ? previewRaw : undefined)

  return {
    displayText: showRich ? stripDocumentPageFitComment(previewRaw) : displayText,
    showRich,
    fitTable,
    isTranslated: false,
    isTranslating,
  }
}
