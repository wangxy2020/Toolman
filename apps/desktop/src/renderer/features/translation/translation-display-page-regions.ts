import {
  peelOcrPageRegionHtml,
  segmentOcrPageRegions,
  type OcrPageRegionConsensus,
  type OcrPageRegions,
} from '@toolman/shared'

/**
 * Resolve header/body/footer for block layout.
 * Prefer HTML markers from wrapOcrPageRegionsHtml so we never peel markers and
 * then re-segment the same page (that duplicated gray header + body crest).
 */
export function resolveDisplayPageRegions(
  text: string,
  consensus?: OcrPageRegionConsensus | null,
): OcrPageRegions {
  const marked = peelOcrPageRegionHtml(text)
  if (marked && (marked.header || marked.footer)) return marked
  return segmentOcrPageRegions(text, consensus)
}
