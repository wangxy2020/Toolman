import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))

describe('PDF OCR production path', () => {
  it('uses single full-page recognizePage — not spatial band OCR', () => {
    const parsePdf = readFileSync(join(here, 'parse-pdf.ts'), 'utf8')
    expect(parsePdf).not.toMatch(/import\s*\{[^}]*recognizePageWithSpatialBands/)
    expect(parsePdf).not.toMatch(/from\s+['"]\.\/pdf-ocr-page-bands/)
    expect(parsePdf).not.toMatch(/await\s+recognizePageWithSpatialBands\s*\(/)
    expect(parsePdf).toMatch(/await\s+(?:options\.ocr\.|ocr\.)recognizePage\s*\(/)
  })
})
