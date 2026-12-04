import { describe, expect, it } from 'vitest'
import { toOdlHybridParseConfig } from './runtime-app-settings.service'

describe('toOdlHybridParseConfig', () => {
  it('forces hybrid-mode full for docling-fast even when settings say auto', () => {
    expect(
      toOdlHybridParseConfig({
        enabled: true,
        backend: 'docling-fast',
        url: 'http://localhost:5002',
        mode: 'auto',
        hancomAiOcrStrategy: 'auto',
      }).mode,
    ).toBe('full')
  })

  it('forces hybrid-mode full when OCR strategy is force', () => {
    expect(
      toOdlHybridParseConfig({
        enabled: true,
        backend: 'hancom-ai',
        url: 'http://localhost:5002',
        mode: 'auto',
        hancomAiOcrStrategy: 'force',
      }).mode,
    ).toBe('full')
  })

  it('keeps auto for hancom-ai smart triage', () => {
    expect(
      toOdlHybridParseConfig({
        enabled: true,
        backend: 'hancom-ai',
        url: 'http://localhost:5002',
        mode: 'auto',
        hancomAiOcrStrategy: 'auto',
      }).mode,
    ).toBe('auto')
  })
})
