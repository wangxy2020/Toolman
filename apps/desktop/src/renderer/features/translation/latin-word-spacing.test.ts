import { describe, expect, it } from 'vitest'
import {
  looksLikeLetterDateLine,
  looksLikeLetterRefLine,
  repairSmashedLatinWords,
  zipLetterRefDateRows,
} from './latin-word-spacing'

describe('latin-word-spacing P0', () => {
  it('repairs smashed TitleCase subject lines', () => {
    expect(repairSmashedLatinWords('Subject: ClaimForVehicleDetention, EmptyTrailerMovements')).toBe(
      'Subject: Claim For Vehicle Detention, Empty Trailer Movements',
    )
  })

  it('pairs Ref and Date onto one display row', () => {
    const zipped = zipLetterRefDateRows(
      [
        "TBEA's Ref: xxx-2026",
        '8th Sept, 2026',
        'The Managing Director',
      ].join('\n'),
    )
    expect(zipped).toContain("TBEA's Ref: xxx-2026")
    expect(zipped).toContain('8th Sept, 2026')
    expect(zipped.split('\n')).toHaveLength(2)
    expect(looksLikeLetterRefLine("TBEA's Ref: xxx-2026")).toBe(true)
    expect(looksLikeLetterDateLine('8th Sept, 2026')).toBe(true)
  })
})
