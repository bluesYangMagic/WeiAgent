import { describe, expect, it } from 'vitest'
import type { ModelInfo } from '@shared/domain/provider'
import {
  isModelError,
  isReasoningModelId,
  resolveModelId,
  suggestModelIds
} from '@shared/lib/model'

const deepseekModels: ModelInfo[] = [
  { id: 'deepseek-flash', label: 'DeepSeek-V4.1-Flash', capabilities: ['text'] },
  { id: 'deepseek-v4-pro', label: 'DeepSeek-V4-Pro', capabilities: ['text'] }
]

describe('isReasoningModelId', () => {
  it('recognizes thinking models', () => {
    for (const model of [
      'deepseek-flash',
      'deepseek-v4-pro',
      'deepseek-v4.1',
      'deepseek-reasoner',
      'vendor/deepseek-flash',
      'o1',
      'o3',
      'o4-mini',
      'gpt-5',
      'gpt-5.1'
    ]) {
      expect(isReasoningModelId(model)).toBe(true)
    }
  })

  it('does not flag non-thinking models', () => {
    for (const model of [
      'deepseek-chat',
      'deepseek-coder',
      'gpt-5-chat-latest',
      'claude-sonnet-4-5',
      'gemini-2.5-pro',
      ''
    ]) {
      expect(isReasoningModelId(model)).toBe(false)
    }
  })
})

const deepseekError =
  'The supported API model names are deepseek-flash, deepseek-v4-pro, ' +
  'but you passed DeepSeek-V4-Flash. (request_id: 98480720)'

describe('resolveModelId', () => {
  it('keeps exact IDs and trims whitespace', () => {
    expect(resolveModelId('  deepseek-flash ', deepseekModels)).toEqual({
      id: 'deepseek-flash',
      matched: 'id'
    })
  })

  it('canonicalises case-insensitive IDs', () => {
    expect(resolveModelId('DEEPSEEK-FLASH', deepseekModels)).toEqual({
      id: 'deepseek-flash',
      matched: 'id'
    })
  })

  it('maps a provider label to its real ID', () => {
    expect(resolveModelId('DeepSeek-V4.1-Flash', deepseekModels)).toEqual({
      id: 'deepseek-flash',
      matched: 'label'
    })
  })

  it('preserves unknown IDs so custom endpoints still work', () => {
    expect(resolveModelId('my-relay/custom-x', deepseekModels)).toEqual({
      id: 'my-relay/custom-x',
      matched: 'none'
    })
    expect(resolveModelId('my-relay/custom-x', [])).toEqual({
      id: 'my-relay/custom-x',
      matched: 'none'
    })
  })

  it('returns an empty ID for empty input', () => {
    expect(resolveModelId('   ', deepseekModels)).toEqual({ id: '', matched: 'none' })
  })

  it('prefers an exact ID over another model label with the same text', () => {
    const models: ModelInfo[] = [
      { id: 'a', label: 'shared', capabilities: ['text'] },
      { id: 'shared', label: 'B', capabilities: ['text'] }
    ]
    expect(resolveModelId('shared', models)).toEqual({ id: 'shared', matched: 'id' })
  })
})

describe('suggestModelIds', () => {
  it('returns the IDs named by the provider error first', () => {
    expect(
      suggestModelIds('DeepSeek-V4-Flash', deepseekModels, { errorText: deepseekError })
    ).toEqual(['deepseek-flash', 'deepseek-v4-pro'])
  })

  it('falls back to fuzzy ranking when the error does not name models', () => {
    const suggestions = suggestModelIds('DeepSeek-V4-Flash', deepseekModels)
    expect(suggestions[0]).toBe('deepseek-flash')
  })

  it('does not invent suggestions for an unrelated custom ID', () => {
    expect(suggestModelIds('my-relay/model-x', deepseekModels)).toEqual([])
  })

  it('returns nothing when the provider has no model list', () => {
    expect(suggestModelIds('DeepSeek-V4-Flash', [], { errorText: deepseekError })).toEqual([])
  })

  it('excludes the failed model and honours the limit', () => {
    expect(
      suggestModelIds('deepseek-v4-pro', deepseekModels, {
        errorText: deepseekError,
        limit: 3
      })
    ).toEqual(['deepseek-flash'])
    expect(suggestModelIds('DeepSeek-V4-Flash', deepseekModels, { limit: 1 })).toEqual([
      'deepseek-flash'
    ])
  })

  it('matches short IDs only as whole tokens', () => {
    const models: ModelInfo[] = [
      { id: 'o1', capabilities: ['text'] },
      { id: 'o1-mini', capabilities: ['text'] }
    ]
    expect(
      suggestModelIds('o1', models, { errorText: 'unknown model o1-mini' })
    ).toEqual(['o1-mini'])
  })
})

describe('isModelError', () => {
  it('recognises the verified DeepSeek failure', () => {
    expect(isModelError({ code: 'invalid_request', message: deepseekError })).toBe(true)
  })

  it('recognises model_not_found and in-stream provider errors', () => {
    expect(isModelError({ code: 'model_not_found', message: '模型或接口不存在' })).toBe(true)
    expect(
      isModelError({ code: 'provider_error', message: 'The model `x` does not exist' })
    ).toBe(true)
  })

  it('ignores context-length and other invalid requests', () => {
    expect(
      isModelError({
        code: 'invalid_request',
        message: "This model's maximum context length is 128000 tokens."
      })
    ).toBe(false)
    expect(isModelError({ code: 'invalid_request', message: '图片过大' })).toBe(false)
    expect(isModelError(null)).toBe(false)
  })

  it('recognises Chinese model errors', () => {
    expect(isModelError({ code: 'invalid_request', message: '模型 deepseek-x 不存在' })).toBe(true)
  })
})
