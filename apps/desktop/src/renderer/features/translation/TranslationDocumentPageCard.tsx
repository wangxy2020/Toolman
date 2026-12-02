import { memo, useCallback } from 'react'
import { useI18n } from '../../i18n/useI18n'
import {
  DOCUMENT_PAGE_FIT_TABLE_CAPS,
  type DocumentPageFitRecord,
} from './document-page-fit'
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
  fitToPage = false,
  clipToPage = false,
  savedFit = null,
  onFitPersist,
  deferFit = false,
  onRetryTranslate,
  documentId = null,
}: {
  page: DocumentPageState
  totalPages: number
  hasModel: boolean
  parseArmed: boolean
  translationArmed?: boolean
  /** Rich markdown/HTML for the final parse/translate layout. */
  heavyContent: boolean
  /** Lock text into the PDF page box — shrink type to fontMin, then scroll if needed. */
  fitToPage?: boolean
  /** Clip to the PDF page box without live font-fit (stable while scrolling). */
  clipToPage?: boolean
  savedFit?: DocumentPageFitRecord | null
  onFitPersist?: (pageNumber: number, fit: DocumentPageFitRecord) => void
  /** Neighbor / mid-fling rows wait so the focused page paints first. */
  deferFit?: boolean
  onRetryTranslate?: (pageNumber: number) => void
  /** Document id for shared 字号 across pages. */
  documentId?: string | null
}) {
  const pageClip = fitToPage || clipToPage
  const { t } = useI18n()
  const mode = resolveDocumentPageCardMode(parseArmed, translationArmed)
  const { displayText, showRich, fitTable, isTranslated, isTranslating } =
    resolveDocumentPageCardView(page, mode, heavyContent)
  const persistFit = useCallback(
    (fit: DocumentPageFitRecord) => onFitPersist?.(page.pageNumber, fit),
    [onFitPersist, page.pageNumber],
  )
  const { boxRef: fitBoxRef, fitStyle } = useFitDocumentPageContent(
    // Fit only after scroll settles on the focused page — never mid-fling.
    fitToPage && heavyContent && !deferFit && Boolean(displayText),
    `${page.pageNumber}:${displayText.length}:${showRich ? 'rich' : 'plain'}:${fitTable ? 'table' : 'prose'}:${isTranslated ? 'zh' : 'src'}`,
    savedFit,
    persistFit,
    fitTable ? DOCUMENT_PAGE_FIT_TABLE_CAPS : undefined,
    deferFit,
    documentId,
    page.pageNumber,
    fitTable ? 'table' : 'prose',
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
            showRich ? (
              <TranslationDocumentMarkdown text={displayText} />
            ) : (
              <TranslationDocumentTranslatedText text={displayText} />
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
          ) : page.status === 'parsing' || isTranslating ? (
            <p className="tm-translation-doc-page-card-placeholder">
              {page.status === 'parsing'
                ? t('translationPage.documents.pageParsing')
                : t('translationPage.documents.pageTranslating')}
            </p>
          ) : page.status === 'parsed' || page.status === 'done' ? null : (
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
      <footer className="tm-translation-doc-page-card-foot" aria-hidden="true">
        {page.pageNumber} / {totalPages || page.pageNumber}
      </footer>
    </article>
  )
})

export { DocumentPageCard }
