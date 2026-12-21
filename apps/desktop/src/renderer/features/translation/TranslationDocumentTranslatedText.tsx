import { memo } from 'react'
import type { PdfLayoutBlock } from '@toolman/shared'
import {
  buildTranslationDisplayBlocks,
  isNumericDisplayCell,
  isTotalDisplayRow,
  listItemsNestUnderNumberedSection,
  resolveTranslationListDepths,
  resolveTranslationTableColumnWidths,
  translationTableHeaderIsLabelRow,
} from './translation-display-blocks'
import { looksLikeClauseListLine } from './translation-display-clauses'
import { layoutBlockStyle, prepareGeometryLayoutBlocks } from './pdf-layout-geometry'

interface Props {
  text: string
  /** Parse preview uses one EN face; Chinese translate uses one ZH face. */
  fontLocale?: 'en' | 'zh'
  /**
   * Digital PDF native geometry. When present, blocks are positioned inside
   * the PDF-matched box. OCR / scan pages omit this and keep flow layout.
   */
  layoutBlocks?: PdfLayoutBlock[]
  /** Document-level clause grid hints so single-clause and continuation pages align. */
  clauseLayout?: { headed: boolean; continuation: boolean }
}

/**
 * Dual-pane body renderer shared by parse preview and Chinese translate.
 * Prefer heading / paragraph / list / table blocks. HTML markup is stripped
 * upstream via prepareBlockDisplayText; rich HTML tables use Markdown only
 * when card-view could not convert them to pipes.
 */
export const TranslationDocumentTranslatedText = memo(function TranslationDocumentTranslatedText({
  text,
  fontLocale = 'en',
  layoutBlocks,
  clauseLayout,
}: Props) {
  const localeClass =
    fontLocale === 'zh'
      ? 'tm-translation-doc-page-card-text--zh'
      : 'tm-translation-doc-page-card-text--en'

  if (layoutBlocks && layoutBlocks.length > 0) {
    // Display-only: region mute + dedupe + P0 Mirror roles. Does not change PDF load.
    const prepared = prepareGeometryLayoutBlocks(layoutBlocks, text)
    const pageWidth = prepared[0]?.pageWidth ?? layoutBlocks[0]!.pageWidth
    const pageHeight = prepared[0]?.pageHeight ?? layoutBlocks[0]!.pageHeight
    return (
      <div
        className={[
          'tm-translation-doc-page-card-text',
          'tm-translation-doc-page-card-text--geometry',
          localeClass,
        ].join(' ')}
        style={{
          aspectRatio: pageWidth > 0 && pageHeight > 0 ? `${pageWidth} / ${pageHeight}` : undefined,
        }}
      >
        {prepared.map((block) => {
          const style = layoutBlockStyle(block)
          const isHeading = block.role === 'heading'
          const indentLevel = Math.min(3, Math.max(0, block.indentLevel ?? 0))
          const nestFromPdf = block.role === 'body' && indentLevel > 0
          const isMetaRow = block.role === 'meta-row' && Boolean(block.metaRight)
          return (
            <div
              key={`${block.y}-${block.x}-${block.text.slice(0, 24)}`}
              className={[
                'tm-translation-doc-layout-block',
                style.textAlign === 'center' ? 'tm-translation-doc-layout-block--center' : '',
                style.textAlign === 'right' ? 'tm-translation-doc-layout-block--right' : '',
                isHeading ? 'tm-translation-doc-layout-block--heading' : '',
                block.role === 'letter-re' ? 'tm-translation-doc-layout-block--letter-re' : '',
                block.role === 'letter-subject'
                  ? 'tm-translation-doc-layout-block--letter-subject'
                  : '',
                block.role === 'signature' ? 'tm-translation-doc-layout-block--signature' : '',
                isMetaRow ? 'tm-translation-doc-layout-block--meta-row' : '',
                nestFromPdf ? `tm-translation-doc-layout-block--indent-${indentLevel}` : '',
                block.region === 'header' ? 'tm-doc-page-header' : '',
                block.region === 'footer' ? 'tm-doc-page-footer' : '',
              ]
                .filter(Boolean)
                .join(' ')}
              style={{
                left: isMetaRow ? '0%' : style.left,
                top: style.top,
                ...(isMetaRow
                  ? { width: '100%' }
                  : style.width
                    ? { width: style.width }
                    : {}),
                ...(style.height ? { height: style.height } : {}),
                ...(style.fontSize ? { fontSize: style.fontSize } : {}),
                ...(style.fontWeight != null ? { fontWeight: style.fontWeight } : {}),
                ...(style.lineHeight != null ? { lineHeight: style.lineHeight } : {}),
                ...(style.whiteSpace && !isMetaRow ? { whiteSpace: style.whiteSpace } : {}),
                textAlign: isMetaRow ? 'left' : style.textAlign,
              }}
            >
              {isMetaRow ? (
                <>
                  <span className="tm-translation-doc-layout-meta-left">{block.text}</span>
                  <span className="tm-translation-doc-layout-meta-right">{block.metaRight}</span>
                </>
              ) : (
                block.text
              )}
            </div>
          )
        })}
      </div>
    )
  }

  const blocks = buildTranslationDisplayBlocks(
    text,
    clauseLayout?.continuation ? { allowSingleClause: true, allowContinuation: true } : undefined,
  )

  return (
    <div className={['tm-translation-doc-page-card-text', localeClass].join(' ')}>
      {blocks.map((block, index) => {
        if (block.type === 'clauses') {
          const withHeadings = Boolean(clauseLayout?.headed) || block.rows.some((row) => row.heading)
          return (
            <div
              key={index}
              className={[
                'tm-doc-clauses',
                withHeadings ? 'tm-doc-clauses--headed' : '',
              ]
                .filter(Boolean)
                .join(' ')}
            >
              {block.rows.map((row, rowIndex) => {
                if (row.title) {
                  return (
                    <div key={rowIndex} className="tm-doc-clause-title">
                      {row.title}
                    </div>
                  )
                }
                const depths = resolveTranslationListDepths(row.body)
                const startsSection = Boolean(row.heading) && rowIndex > 0
                const rowClass = startsSection ? ' tm-doc-clause--section-start' : ''
                return (
                  <div key={rowIndex} className={`tm-doc-clause${rowClass}`}>
                    {withHeadings ? (
                      <div className="tm-doc-clause-heading">{row.heading ?? ''}</div>
                    ) : null}
                    <div className="tm-doc-clause-number">{row.number ?? ''}</div>
                    <div className="tm-doc-clause-body">
                      {row.body.map((line, lineIndex) =>
                        looksLikeClauseListLine(line) ? (
                          <p
                            key={lineIndex}
                            className={`tm-doc-clause-item tm-doc-clause-item--depth-${Math.max(1, depths[lineIndex] ?? 1)}`}
                          >
                            {line}
                          </p>
                        ) : (
                          <p key={lineIndex} className="tm-doc-clause-para">
                            {line}
                          </p>
                        ),
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
          )
        }
        if (block.type === 'table') {
          const showHeader = translationTableHeaderIsLabelRow(block.headers)
          const bodyRows = showHeader ? block.rows : [block.headers, ...block.rows]
          const columnWidths = resolveTranslationTableColumnWidths(block.headers, block.rows)
          return (
            <div key={index} className="tm-translation-doc-table-wrap">
              <table
                className={[
                  'tm-translation-doc-table',
                  'tm-translation-doc-table--flow',
                  columnWidths.length > 0 ? 'tm-translation-doc-table--sized' : '',
                ]
                  .filter(Boolean)
                  .join(' ')}
              >
                {columnWidths.length > 0 ? (
                  <colgroup>
                    {columnWidths.map((width, colIndex) => (
                      <col key={colIndex} style={{ width: `${width}%` }} />
                    ))}
                  </colgroup>
                ) : null}
                {showHeader ? (
                  <thead>
                    <tr>
                      {block.headers.map((cell, cellIndex) => (
                        <th
                          key={cellIndex}
                          className={
                            isNumericDisplayCell(cell) ? 'tm-translation-doc-table-cell--num' : undefined
                          }
                        >
                          {cell}
                        </th>
                      ))}
                    </tr>
                  </thead>
                ) : null}
                <tbody>
                  {bodyRows.map((row, rowIndex) => (
                    <tr
                      key={rowIndex}
                      className={isTotalDisplayRow(row) ? 'tm-translation-doc-table-row--total' : undefined}
                    >
                      {row.map((cell, cellIndex) => (
                        <td
                          key={cellIndex}
                          className={
                            isNumericDisplayCell(cell) ? 'tm-translation-doc-table-cell--num' : undefined
                          }
                        >
                          {cell}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        }
        if (block.type === 'heading') {
          const Tag = block.level === 1 ? 'h1' : block.level === 3 ? 'h3' : 'h2'
          return (
            <Tag
              key={index}
              className={`tm-translation-doc-page-heading tm-translation-doc-page-heading--h${block.level}`}
            >
              {block.text}
            </Tag>
          )
        }
        if (block.type === 'list') {
          const nestArabic = listItemsNestUnderNumberedSection(blocks, index)
          const depths = resolveTranslationListDepths(block.items, {
            nestArabicUnderSection: nestArabic,
          })
          return (
            <ul key={index} className="tm-translation-doc-page-list">
              {block.items.map((item, itemIndex) => {
                const depth = depths[itemIndex] ?? 0
                return (
                  <li
                    key={itemIndex}
                    className={[
                      'tm-translation-doc-page-list-item',
                      depth > 0 ? `tm-translation-doc-page-list-item--depth-${depth}` : '',
                    ]
                      .filter(Boolean)
                      .join(' ')}
                  >
                    {item}
                  </li>
                )
              })}
            </ul>
          )
        }
        if (block.type === 'footnote') {
          return (
            <p key={index} className="tm-translation-doc-page-footnote">
              {block.text}
            </p>
          )
        }
        if (block.type === 'page-header') {
          return (
            <div key={index} className="tm-doc-page-header">
              {block.text.trim()}
            </div>
          )
        }
        if (block.type === 'page-footer') {
          return (
            <div key={index} className="tm-doc-page-footer">
              {block.text.trim()}
            </div>
          )
        }
        if (block.type === 'meta-row') {
          return (
            <div key={index} className="tm-translation-doc-page-meta-row">
              <span className="tm-translation-doc-page-meta-row-left">{block.left}</span>
              <span className="tm-translation-doc-page-meta-row-right">{block.right}</span>
            </div>
          )
        }
        if (block.type === 'meta') {
          const emphasis =
            block.emphasis === 're'
              ? 'tm-translation-doc-page-meta--re'
              : block.emphasis === 'subject'
                ? 'tm-translation-doc-page-meta--subject'
                : ''
          return (
            <p
              key={index}
              className={['tm-translation-doc-page-meta', emphasis].filter(Boolean).join(' ')}
            >
              {block.text.trim()}
            </p>
          )
        }
        return (
          <p key={index} className="tm-translation-doc-page-para">
            {block.text.replace(/^#+\s+/, '').trim()}
          </p>
        )
      })}
    </div>
  )
})
