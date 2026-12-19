import { describe, expect, it } from 'vitest'

import type { ProviderConfig } from '../types.js'
import { mergeExtraBody, preferAnswerContent } from './openai-shared.js'

describe('preferAnswerContent', () => {
  it('keeps visible content when present', () => {
    expect(preferAnswerContent('  你好  ', 'hidden reasoning')).toBe('  你好  ')
  })

  it('falls back to reasoning when content is empty', () => {
    expect(preferAnswerContent('', '你的穿着太惊艳了。无可挑剔。')).toBe(
      '你的穿着太惊艳了。无可挑剔。',
    )
    expect(preferAnswerContent('   ', 'fallback')).toBe('fallback')
  })
})

describe('mergeExtraBody', () => {
  const ollama = { type: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1' } as ProviderConfig

  it('turns think:false into reasoning_effort none, which the Ollama /v1 endpoint honors', () => {
    expect(mergeExtraBody(ollama, 'qwen3.5:9b', { think: false })).toMatchObject({
      think: false,
      reasoning_effort: 'none',
    })
  })

  it('leaves thinking on when nobody asked to turn it off', () => {
    expect(mergeExtraBody(ollama, 'qwen3.5:9b', {}).reasoning_effort).toBeUndefined()
    expect(mergeExtraBody(ollama, 'qwen3.5:9b', { think: false, reasoning_effort: 'low' }).reasoning_effort).toBe('low')
  })
})
