import { describe, expect, it } from 'vitest'

import { isChatModelId } from './provider.service'
import { preserveModelOrder } from './provider/helpers'

describe('provider.service helpers', () => {
  it('filters embedding models from chat model ids', () => {
    expect(isChatModelId('gpt-4o-mini')).toBe(true)
    expect(isChatModelId('bge-large')).toBe(false)
    expect(isChatModelId('nomic-embed-text')).toBe(false)
  })

  it('keeps a saved model order when the provider returns a different order', () => {
    const existing = [{ id: 'gemma4:latest' }, { id: 'qwen3.5:9b' }, { id: 'qwen3.8:27b' }]
    const fetched = [
      { id: 'qwen3.8:27b', name: 'qwen3.8:27b' },
      { id: 'gemma4:latest', name: 'gemma4:latest' },
      { id: 'qwen3.5:9b', name: 'qwen3.5:9b' },
      { id: 'glm-ocr:latest', name: 'glm-ocr:latest' },
    ]
    expect(preserveModelOrder(existing, fetched).map((model) => model.id)).toEqual([
      'gemma4:latest',
      'qwen3.5:9b',
      'qwen3.8:27b',
      'glm-ocr:latest',
    ])
  })
})
