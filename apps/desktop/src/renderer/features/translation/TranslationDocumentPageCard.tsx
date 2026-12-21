import { memo, useCallback } from 'react'
import { useI18n } from '../../i18n/useI18n'
import type { DocumentPageFitRecord } from './document-page-fit'
import {
  resolveDocumentPageCardMode,
  resolveDocumentPageCardView,
} from './document-page-card-view'
import { useFitDocumentPageContent } from './useFitDocumentPageContent'
import { TranslationDocumentMarkdown } from './TranslationDocumentMarkdown'
import { TranslationDocumentTranslatedText } from './TranslationDocumentTranslatedText'
import {
  emptyPageMessageKey,
  HYBRID_UNAVAILABLE_ERROR,
} from './translation-page-source-quality'
import type { DocumentPageState } from './useDocumentPageTranslation'

function statusToneClass(status: DocumentPageState['status']): string {
  if (status === 'parsing') return 'tm-translation-doc-page-card-status--parsing'
  if (status === 'loading-source' || status === 'translating') {
    return 'tm-translation-doc-page-card-status--translating'
  }
  if (status === 'error') return 'tm-translation-doc-page-card-status--error'
  if (status === 'parsed') return 'tm-translation-doc-page-card-status--parsed'
  if (status === 'done') return 'tm-translation-doc-page-card-status--done'
  return ''
}

const DocumentPageCard = memo(function DocumentPageCard({
  page,
  totalPages,
  hasModel,
  parseArmed,
  translationArmed = false,
  heavyContent,
  clipToPage = false,
  savedFit = null,
  onFitPersist,
  onRetryTranslate,
  documentId = null,
  clauseLayout,
}: {
  page: DocumentPageState
  totalPages: number
  hasModel: boolean
  parseArmed: boolean
  translationArmed?: boolean
  /** Rich markdown/HTML for the final parse/translate layout. */
  heavyContent: boolean
  /** Keep text inside the PDF page box — width-tied 字号 + per-page scale; never scrollbars. */
  clipToPage?: boolean
  savedFit?: DocumentPageFitRecord | null
  onFitPersist?: (pageNumber: number, fit: DocumentPageFitRecord) => void
  onRetryTranslate?: (pageNumber: number) => void
  /** Document id for the per-page fit cache. */
  documentId?: string | null
  /** Document-level clause grid hints so single-clause and continuation pages align. */
  clauseLayout?: { headed: boolean; continuation: boolean }
}) {
  const pageClip = clipToPage
  const { t } = useI18n()
  const mode = resolveDocumentPageCardMode(parseArmed, translationArmed)
  const { displayText, showRich, fitTable, isTranslated, isTranslating } =
    resolveDocumentPageCardView(page, mode, heavyContent)
  const persistFit = useCallback(
    (fit: DocumentPageFitRecord) => onFitPersist?.(page.pageNumber, fit),
    [onFitPersist, page.pageNumber],
  )
  const { boxRef: fitBoxRef, fitStyle } = useFitDocumentPageContent(
    pageClip && Boolean(displayText),
    `${fitTable ? 'table' : 'prose'}:${isTranslated ? 'zh' : 'src'}:${showRich ? 'rich' : 'plain'}:${displayText.length}`,
    savedFit,
    persistFit,
    documentId,
    page.pageNumber,
  )
  const statusLabel =
    page.status === 'parsing'
      ? t('translationPage.documents.pageParsing')
      : isTranslating
        ? t('translationPage.documents.pageTranslating')
        : page.status === 'error'
          ? t('translationPage.documents.pageError')
          : page.status === 'empty'
            ? t(`translationPage.documents.${emptyPageMessageKey(page.error)}`)
            : page.status === 'parsed' || (page.status === 'done' && mode === 'parse')
              ? t('translationPage.documents.pageParsed')
              : page.status === 'done'
                ? t('translationPage.documents.pageDone')
                : t('translationPage.documents.pagePending')
  const canRetry =
    page.status === 'error' && Boolean(onRetryTranslate) && mode !== 'parse' && hasModel

  return (
    <article className="tm-translation-doc-page-card">
      <header className="tm-translation-doc-page-card-head">
        <span>
          {t('translationPage.documents.pageLabel', {
            page: String(page.pageNumber),
            total: String(totalPages || page.pageNumber),
          })}
        </span>
        <span className={`tm-translation-doc-page-card-status ${statusToneClass(page.status)}`.trim()}>
          {statusLabel}
          {canRetry ? (
            <>
              {' · '}
              <button
                type="button"
                className="tm-translation-doc-page-card-retry"
                onClick={() => onRetryTranslate?.(page.pageNumber)}
              >
                {t('translationPage.documents.pageRetry')}
              </button>
            </>
          ) : null}
        </span>
      </header>
      <div
        ref={fitBoxRef}
        style={pageClip ? fitStyle : undefined}
        className={[
          'tm-translation-doc-page-card-body',
          pageClip ? 'tm-translation-doc-page-card-body--fit' : '',
          pageClip && fitTable ? 'tm-translation-doc-page-card-body--fit-table' : '',
        ]
          .filter(Boolean)
          .join(' ')}
      >
        <div className={pageClip ? 'tm-translation-doc-fit' : undefined}>
          {displayText ? (
            showRich && !(mode === 'parse' && page.layoutBlocks?.length) ? (
              <TranslationDocumentMarkdown
                text={displayText}
                fontLocale={isTranslated ? 'zh' : 'en'}
              />
            ) : (
              <TranslationDocumentTranslatedText
                text={displayText}
                fontLocale={isTranslated ? 'zh' : 'en'}
                layoutBlocks={
                  mode === 'parse' && !isTranslated ? page.layoutBlocks : undefined
                }
                clauseLayout={clauseLayout}
              />
            )
          ) : page.status === 'error' ? (
            <p className="tm-translation-doc-page-card-placeholder tm-translation-doc-page-card-placeholder--error">
              {page.error === HYBRID_UNAVAILABLE_ERROR
                ? t(`translationPage.documents.${emptyPageMessageKey(page.error)}`)
                : page.error || t('translationPage.documents.pageError')}
            </p>
          ) : page.status === 'empty' ? (
            <p className="tm-translation-doc-page-card-placeholder">
              {t(`translationPage.documents.${emptyPageMessageKey(page.error)}`)}
            </p>
          ) : page.status === 'parsing' || isTranslating || page.status === 'parsed' || page.status === 'done' ? null : (
            <p className="tm-translation-doc-page-card-placeholder">
              {mode === 'parse'
                ? t('translationPage.documents.pageClickParse')
                : hasModel
                  ? t('translationPage.documents.pageClickTranslate')
                  : t('translationPage.workspace.noModel')}
            </p>
          )}
        </div>
      </div>
    </article>
  )
})

export { DocumentPageCard }
