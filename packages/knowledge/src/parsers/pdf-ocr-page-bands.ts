/**
 * Optional utility: split a rendered OCR page into top / mid / bottom bands and
 * OCR each in visual order. Production parse / extract / ingest paths must call
 * `recognizePage` once per full page instead — bands are ~3× slower and can
 * mix/drop seam text. Keep this module for experiments and unit tests only.
 */

import {
  mergeOcrPageBandTexts,
  resolveOcrPageBandRanges,
  type OcrPageBandTexts,
} from '@toolman/shared'
import type { OcrPageRecognizer } from './parse-pdf.js'

export type { OcrPageBandTexts }

export interface OcrPageBandImages {
  header: Buffer
  body: Buffer
  footer: Buffer
  mimeType: 'image/png' | 'image/jpeg'
}

async function loadCanvasImage(bytes: Buffer) {
  const { loadImage, createCanvas } = await import('@napi-rs/canvas')
  const image = await loadImage(bytes)
  return { image, createCanvas }
}

function encodeBand(
  createCanvas: Awaited<ReturnType<typeof loadCanvasImage>>['createCanvas'],
  image: Awaited<ReturnType<typeof loadCanvasImage>>['image'],
  y0: number,
  y1: number,
  mimeType: 'image/png' | 'image/jpeg',
): Buffer {
  const width = Math.max(1, Math.floor(image.width))
  const top = Math.max(0, Math.min(image.height, Math.floor(y0)))
  const bottom = Math.max(top + 1, Math.min(image.height, Math.ceil(y1)))
  const height = Math.max(1, bottom - top)
  const canvas = createCanvas(width, height)
  canvas.getContext('2d').drawImage(image, 0, top, width, height, 0, 0, width, height)
  return mimeType === 'image/png' ? canvas.toBuffer('image/png') : canvas.toBuffer('image/jpeg', 85)
}

/** Crop a full-page OCR render into overlapping header / body / footer bands. */
export async function cropOcrPageBands(
  pageImage: Buffer,
  mimeType: 'image/png' | 'image/jpeg' = 'image/jpeg',
): Promise<OcrPageBandImages> {
  const { image, createCanvas } = await loadCanvasImage(pageImage)
  const ranges = resolveOcrPageBandRanges(image.height)
  return {
    header: encodeBand(createCanvas, image, ranges.header[0], ranges.header[1], mimeType),
    body: encodeBand(createCanvas, image, ranges.body[0], ranges.body[1], mimeType),
    footer: encodeBand(createCanvas, image, ranges.footer[0], ranges.footer[1], mimeType),
    mimeType,
  }
}

/**
 * OCR top → mid → bottom bands and merge. Falls back to a single full-page OCR
 * when a band crop fails.
 */
export async function recognizePageWithSpatialBands(
  input: {
    png: Buffer
    mimeType?: string
    pageNumber: number
    totalPages: number
    retry?: boolean
  },
  recognizePage: OcrPageRecognizer,
): Promise<string> {
  const mimeType = input.mimeType === 'image/png' ? 'image/png' : 'image/jpeg'
  let bands: OcrPageBandImages
  try {
    bands = await cropOcrPageBands(input.png, mimeType)
  } catch {
    return recognizePage(input)
  }

  const recognizeBand = async (png: Buffer) =>
    recognizePage({
      png,
      mimeType: bands.mimeType,
      pageNumber: input.pageNumber,
      totalPages: input.totalPages,
      retry: input.retry,
    })

  // Sequential: OCR slot is usually concurrency 1; keeps page order predictable.
  const header = await recognizeBand(bands.header)
  const body = await recognizeBand(bands.body)
  const footer = await recognizeBand(bands.footer)

  const merged = mergeOcrPageBandTexts({ header, body, footer })
  if (merged.trim()) return merged

  // Empty band merge — last resort full page.
  return recognizePage(input)
}
