import { memo } from 'react'
import type { Components } from 'react-markdown'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { stripDocumentPageFitComment } from './document-page-fit'
import {
  gfmTablesToHtml,
  hasGfmTableMarkup,
  hasHtmlMarkup,
  repairDocumentPreviewTables,
  sanitizeDocumentPreviewHtml,
} from './translation-page-source-quality'
import { withHtmlTextLineBreaks, withMarkdownHardLineBreaks } from './translation-paragraphs'

interface Props {
  text: string
  fontLocale?: 'en' | 'zh'
}

const markdownComponents: Components = {
  table: ({ children }) => (
    <div className="tm-translation-doc-table-wrap">
      <table className="tm-translation-doc-table">{children}</table>
    </div>
  ),
}

/** Saved ODL HTML is injected once; GFM markdown uses remark without rehype-raw. */
export const TranslationDocumentMarkdown = memo(function TranslationDocumentMarkdown({
  text,
  fontLocale = 'en',
}: Props) {
  const body = stripDocumentPageFitComment(text)
  if (!body) return null
  const localeClass =
    fontLocale === 'zh' ? 'tm-translation-doc-markdown--zh' : 'tm-translation-doc-markdown--en'

  // Prefer HTML tables (including GFM→HTML) so Contract Data grids use table CSS.
  // Also repair pages that are mostly `|row|` pipes (continuation tables).
  if (hasHtmlMarkup(body) || hasGfmTableMarkup(body) || /^\s*\|.+\|/m.test(body)) {
    const base =
      hasHtmlMarkup(body) && /<table\b/i.test(body)
        ? body
        : hasGfmTableMarkup(body)
          ? gfmTablesToHtml(body)
          : body
    const html = repairDocumentPreviewTables(base)
    // Sanitize first, then insert <br> into text nodes — never mutate unsanitized markup.
    return (
      <div
        className={`tm-translation-doc-markdown ${localeClass}`}
        dangerouslySetInnerHTML={{
          __html: withHtmlTextLineBreaks(sanitizeDocumentPreviewHtml(html)),
        }}
      />
    )
  }

  return (
    <div className={`tm-translation-doc-markdown ${localeClass}`}>
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>
        {withMarkdownHardLineBreaks(body)}
      </ReactMarkdown>
    </div>
  )
})
