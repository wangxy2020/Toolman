import { useCallback } from 'react'
import {
  clearOcrRegionConsensusSession,
  updateOcrRegionConsensusSession,
  type OcrPageRegionConsensus,
  type PdfLayoutBlock,
  type TranslationLanguage,
} from '@toolman/shared'
import { cachePageState } from './document-page-cache'
import { resolvedPageCount, resolveTranslationSourceText } from './document-page-parse-helpers'
import { resolveParseDisplayContent } from './document-page-parse-display'
import { prepareGeometryLayoutBlocks } from './pdf-layout-geometry'
import type { DocumentPageRefs, DocumentPageSetters, DocumentPageState } from './document-page-types'
import {
  hasDisplayableParsePreviewContent,
  hasUsableParsePreviewContent,
  sanitizeParsePreviewContent,
} from './translation-page-source-quality'

interface ParseApplyDeps {
  filePath: string | null
  documentId: string | null
  modelId: string | null
  languages: [TranslationLanguage, TranslationLanguage]
  autoDetectSource: boolean
  refs: DocumentPageRefs
  setters: Pick<DocumentPageSetters, 'setPages'>
}

function consensusSessionKey(documentId: string | null, filePath: string | null): string {
  return (documentId || filePath || '').trim()
}

function pageSourceForRegions(page: DocumentPageState): string {
  return (page.sourceText || page.translatedText || page.parsedMarkdown || '').trim()
}

export function clearDocumentOcrRegionConsensus(
  documentId: string | null,
  filePath: string | null,
): void {
  const key = consensusSessionKey(documentId, filePath)
  if (key) clearOcrRegionConsensusSession(key)
}

export function useDocumentPageParseApply({
  filePath,
  documentId,
  modelId,
  languages,
  autoDetectSource,
  refs,
  setters,
}: ParseApplyDeps) {
  const applyParseResults = useCallback(
    (
      pageNumbers: number[],
      pagesData: Array<{
        pageNumber: number
        text?: string
        markdown?: string
        blocks?: PdfLayoutBlock[]
      }>,
      options?: { emptyAsParsing?: boolean; previewLenient?: boolean },
    ): number[] => {
      const emptyAsParsing = options?.emptyAsParsing ?? false
      const previewLenient = options?.previewLenient ?? false
      const byPage = new Map(pagesData.map((page) => [page.pageNumber, page]))
      const emptyPages: number[] = []
      const patches = new Map<number, Partial<DocumentPageState>>()
      const sessionKey = consensusSessionKey(documentId, filePath)

      let consensus: OcrPageRegionConsensus | null = null
      if (sessionKey) {
        for (const pageNumber of pageNumbers) {
          const row = byPage.get(pageNumber)
          const raw = (row?.text ?? row?.markdown ?? '').trim()
          if (raw) consensus = updateOcrRegionConsensusSession(sessionKey, pageNumber, raw)
        }
      }

      for (const pageNumber of pageNumbers) {
        const row = byPage.get(pageNumber)
        const rawMarkdown = row?.markdown?.trim() ?? row?.text?.trim() ?? ''
        const rawPlain = row?.text?.trim() ?? rawMarkdown
        const { text: plain, markdown } = sanitizeParsePreviewContent(rawPlain, rawMarkdown)
        const hasContent = previewLenient
          ? hasDisplayableParsePreviewContent(plain, markdown)
          : hasUsableParsePreviewContent(plain, markdown)
        const sourceForTranslate = resolveTranslationSourceText(rawPlain, rawMarkdown)
        const { displayPlain, displayMarkdown } = resolveParseDisplayContent(
          plain,
          markdown,
          rawPlain,
          rawMarkdown,
          consensus,
        )
        // Display-prep only: drop near-dup geometry blocks using the same plain
        // that already ran relocate/dedupe — does not touch PDF load.
        const layoutBlocks =
          row?.blocks && row.blocks.length > 0
            ? prepareGeometryLayoutBlocks(row.blocks, displayMarkdown).map(
                ({
                  region: _region,
                  role: _role,
                  metaRight: _metaRight,
                  lineGapPt: _lineGapPt,
                  ...block
                }) => block,
              )
            : undefined
        const storedBlocks =
          layoutBlocks && layoutBlocks.length > 0 ? layoutBlocks : undefined
        if (hasContent) {
          patches.set(pageNumber, {
            status: 'parsed',
            translatedText: displayPlain,
            parsedMarkdown: displayMarkdown,
            sourceText: sourceForTranslate || displayPlain,
            layoutBlocks: storedBlocks,
            error: undefined,
          })
        } else {
          emptyPages.push(pageNumber)
          patches.set(pageNumber, {
            status: emptyAsParsing ? 'parsing' : 'empty',
            translatedText: displayPlain,
            parsedMarkdown: displayMarkdown,
            layoutBlocks: storedBlocks,
            error: emptyAsParsing ? undefined : 'empty',
          })
        }
      }

      // When consensus first appears / changes, re-wrap earlier pages with the shared crest.
      const batchNumbers = new Set(pageNumbers)
      if (consensus && (consensus.header || consensus.footer)) {
        for (const page of refs.pagesRef.current) {
          if (batchNumbers.has(page.pageNumber)) continue
          if (page.status !== 'parsed' && page.status !== 'empty') continue
          const source = pageSourceForRegions(page)
          if (!source) continue
          const sanitized = sanitizeParsePreviewContent(source, page.parsedMarkdown ?? source)
          const { displayPlain, displayMarkdown } = resolveParseDisplayContent(
            sanitized.text,
            sanitized.markdown,
            source,
            page.parsedMarkdown ?? source,
            consensus,
          )
          if (
            displayPlain === page.translatedText &&
            displayMarkdown === (page.parsedMarkdown ?? '')
          ) {
            continue
          }
          patches.set(page.pageNumber, {
            translatedText: displayPlain,
            parsedMarkdown: displayMarkdown,
            status: page.status === 'empty' ? 'empty' : 'parsed',
            error: page.status === 'empty' ? page.error : undefined,
          })
        }
      }

      setters.setPages((prev) => {
        const pageLimit = resolvedPageCount(refs.totalPagesRef.current, prev.length)
        const seed =
          refs.pagesRef.current.length >= prev.length ? refs.pagesRef.current : prev
        const fillStatus = emptyAsParsing ? ('parsing' as const) : ('idle' as const)
        let next = seed.map((page) => {
          const patch = patches.get(page.pageNumber)
          if (!patch) return page
          if (
            page.status === 'translating' ||
            page.status === 'loading-source' ||
            page.status === 'done'
          ) {
            if (!page.sourceText.trim() && patch.sourceText?.trim()) {
              return { ...page, sourceText: patch.sourceText }
            }
            return page
          }
          return { ...page, ...patch }
        })
        if (pageLimit > next.length) {
          for (let pageNumber = next.length + 1; pageNumber <= pageLimit; pageNumber += 1) {
            const patch = patches.get(pageNumber)
            next.push({
              pageNumber,
              sourceText: '',
              translatedText: '',
              status: fillStatus,
              ...patch,
            })
          }
        }
        for (const pageNumber of [...patches.keys()]) {
          if (next.some((page) => page.pageNumber === pageNumber)) continue
          if (pageLimit > 0 && pageNumber > pageLimit) continue
          const patch = patches.get(pageNumber)
          if (!patch) continue
          next = [
            ...next,
            {
              pageNumber,
              sourceText: '',
              translatedText: '',
              status: fillStatus,
              ...patch,
            },
          ].sort((left, right) => left.pageNumber - right.pageNumber)
        }
        refs.pagesRef.current = next
        if (documentId && filePath) {
          for (const pageNumber of patches.keys()) {
            const updated = next.find((page) => page.pageNumber === pageNumber)
            if (updated) {
              cachePageState(
                documentId,
                filePath,
                modelId,
                languages,
                autoDetectSource,
                updated,
              )
            }
          }
        }
        return next
      })

      return emptyPages
    },
    [autoDetectSource, documentId, filePath, languages, modelId, refs, setters],
  )

  return { applyParseResults }
}
