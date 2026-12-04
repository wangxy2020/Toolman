import { describe, expect, it } from 'vitest'
import { rescaleOdlLayoutBlocks } from './odl-json-layout.js'
import type { DocumentPageLayoutBlock } from './types.js'

describe('rescaleOdlLayoutBlocks', () => {
  it('scales coordinates when page dimensions change', () => {
    const blocks: DocumentPageLayoutBlock[] = [
      {
        text: 'Hello',
        x: 100,
        y: 200,
        width: 400,
        height: 40,
        pageWidth: 1000,
        pageHeight: 1400,
      },
    ]
    const scaled = rescaleOdlLayoutBlocks(blocks, 500, 700)
    expect(scaled[0]).toMatchObject({
      text: 'Hello',
      x: 50,
      y: 100,
      width: 200,
      height: 20,
      pageWidth: 500,
      pageHeight: 700,
    })
  })

  it('is a no-op when dimensions already match', () => {
    const blocks: DocumentPageLayoutBlock[] = [
      {
        text: 'Same',
        x: 72,
        y: 700,
        width: 200,
        height: 12,
        pageWidth: 612,
        pageHeight: 792,
      },
    ]
    expect(rescaleOdlLayoutBlocks(blocks, 612, 792)[0]).toBe(blocks[0])
  })
})
