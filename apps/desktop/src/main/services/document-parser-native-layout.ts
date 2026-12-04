import { extractPdfPageTexts, isPdfPageTextUsable, type PdfPageText } from '@toolman/knowledge'
import { rescaleOdlLayoutBlocks } from '@toolman/opendataloader'
import { getPdfMetadata } from './document-parser-odl-cache'

/**
 * Phase B: keep / normalize Hybrid ODL JSON bbox blocks on scan pages.
 *
 * Blocks are produced by {@link import('@toolman/opendataloader').parseOpenDataLoaderOutput}
 * from ODL `bounding box` elements. This pass rescales bbox + page dims from
 * pdf.js metadata when available so dual-pane CSS % match the PDF canvas.
 * Do not invent geometry and do not call band OCR from here.
 */
export async function enrichPagesWithOcrLayout(
  filePath: string,
  pages: PdfPageText[],
): Promise<void> {
  if (pages.length === 0) return
  if (!pages.some((page) => (page.blocks?.length ?? 0) > 0)) return

  let pageWidth: number | undefined
  let pageHeight: number | undefined
  try {
    const meta = await getPdfMetadata(filePath)
    pageWidth = meta?.pageWidth
    pageHeight = meta?.pageHeight
  } catch {
    // Metadata optional — keep dims already on the blocks.
  }
  if (!(pageWidth && pageWidth > 0 && pageHeight && pageHeight > 0)) return

  for (const page of pages) {
    if (!page.blocks?.length) continue
    page.blocks = rescaleOdlLayoutBlocks(page.blocks, pageWidth, pageHeight)
  }
}

/**
 * Attach pdf.js text-layer geometry to dual-pane pages when the native layer
 * is usable (digital PDFs). OCR / empty scan shells keep no blocks unless
 * Hybrid already attached ODL JSON boxes (Phase B) — those are left intact.
 *
 * When native text is usable and the page does not already hold denser OCR
 * content, prefer native text + blocks so the parse pane can position by
 * PDF geometry.
 */
export async function enrichPagesWithNativePdfLayout(
  filePath: string,
  pages: PdfPageText[],
): Promise<void> {
  if (pages.length === 0) return
  const pageNumbers = pages.map((page) => page.pageNumber).sort((a, b) => a - b)
  const start = pageNumbers[0]!
  const end = pageNumbers[pageNumbers.length - 1]!
  try {
    const extracted = await extractPdfPageTexts(filePath, start, end)
    for (const row of extracted.pages) {
      const page = pages.find((item) => item.pageNumber === row.pageNumber)
      if (!page) continue
      const blocks = row.blocks
      const native = row.text.trim()
      if (!blocks?.length || !isPdfPageTextUsable(native)) {
        // Preserve Hybrid/ODL bbox blocks when native geometry is missing.
        continue
      }

      const current = page.text.trim()
      // Denser OCR / Hybrid body — keep that text and any ODL bbox already on the page.
      if (
        isPdfPageTextUsable(current) &&
        current.length > Math.max(48, Math.floor(native.length * 1.25)) &&
        current !== native
      ) {
        continue
      }

      page.blocks = blocks
      if (!isPdfPageTextUsable(current) || current.length < Math.floor(native.length * 0.85)) {
        page.text = row.text
        page.markdown = row.text
      }
    }
  } catch {
    // pdf.js may fail on broken docs — preview continues without geometry.
  }
}
