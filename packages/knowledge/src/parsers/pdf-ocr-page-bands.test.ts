import { describe, expect, it } from 'vitest'
import { resolveOcrPageBandRanges } from '@toolman/shared'
import { cropOcrPageBands } from './pdf-ocr-page-bands.js'

describe('pdf-ocr-page-bands', () => {
  it('crops a solid page image into top/mid/bottom buffers', async () => {
    const { createCanvas } = await import('@napi-rs/canvas')
    const canvas = createCanvas(200, 1000)
    const ctx = canvas.getContext('2d')
    // Distinct band colors so crops are non-empty and sized by geometry.
    ctx.fillStyle = '#111111'
    ctx.fillRect(0, 0, 200, 200)
    ctx.fillStyle = '#888888'
    ctx.fillRect(0, 200, 200, 600)
    ctx.fillStyle = '#eeeeee'
    ctx.fillRect(0, 800, 200, 200)
    const png = canvas.toBuffer('image/png')

    const bands = await cropOcrPageBands(png, 'image/png')
    expect(bands.header.length).toBeGreaterThan(100)
    expect(bands.body.length).toBeGreaterThan(100)
    expect(bands.footer.length).toBeGreaterThan(100)

    const ranges = resolveOcrPageBandRanges(1000)
    const headerImg = await (await import('@napi-rs/canvas')).loadImage(bands.header)
    const footerImg = await (await import('@napi-rs/canvas')).loadImage(bands.footer)
    expect(headerImg.height).toBe(ranges.header[1] - ranges.header[0])
    expect(footerImg.height).toBe(ranges.footer[1] - ranges.footer[0])
  })
})
