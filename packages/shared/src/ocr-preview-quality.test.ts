import { describe, expect, it } from 'vitest'
import {
  detectOcrCollapsedContent,
  isUsableOdlPreviewContent,
  stripOcrCollapsedContent,
} from './ocr-preview-quality.js'

describe('ocr-preview-quality', () => {
  it('detects blank-line separated duplicate runs', () => {
    const text = Array.from({ length: 40 }, () => '27').join('\n\n')
    expect(detectOcrCollapsedContent(text).isCollapsed).toBe(true)
    expect(stripOcrCollapsedContent(text)).toBe('')
  })

  it('salvages meaningful lines mixed with collapsed numeric noise', () => {
    const text = [
      'Click Download to see negotiation minutes.',
      'SAR',
      ...Array.from({ length: 40 }, () => '27'),
    ].join('\n\n')
    expect(stripOcrCollapsedContent(text)).toBe(
      'Click Download to see negotiation minutes.\nSAR',
    )
  })

  it('marks collapsed preview as unusable', () => {
    const spam = Array.from({ length: 40 }, () => '27').join('\n')
    expect(isUsableOdlPreviewContent(spam)).toBe(false)
  })

  it('accepts healthy preview content', () => {
    expect(isUsableOdlPreviewContent('# CONTRACT FOR Hamlet Electrification Project')).toBe(true)
  })

  it('accepts long English insurance prose despite low uniqueCharRatio', () => {
    // Mirrors EAR policy scan OCR (pp.21–22): dense English clauses where
    // uniqueChars/totalChars falls below minUniqueCharRatio (~0.05) as length grows.
    const clause =
      'Claim Preparation Cost — The Insurers will indemnify the Insured in respect of ' +
      'reasonable charges payable by the Insured to their professional accountants for ' +
      'producing particulars required by the Insurers in connection with a claim. '
    const text = Array.from({ length: 25 }, (_, index) => `${clause} Endorsement ${index + 22}.`).join(
      '\n',
    )
    const detection = detectOcrCollapsedContent(text)
    expect(detection.uniqueCharRatio).toBeLessThan(0.05)
    expect(detection.isCollapsed).toBe(false)
    expect(isUsableOdlPreviewContent(text)).toBe(true)
  })

  it('still flags low-alphabet spam via uniqueCharRatio branch', () => {
    const spam = Array.from({ length: 20 }, () => '..').join('\n')
    expect(detectOcrCollapsedContent(spam).isCollapsed).toBe(true)
    expect(isUsableOdlPreviewContent(spam)).toBe(false)
  })
})
