import { describe, expect, it } from 'vitest'
import type { AdapterKind, ProviderInfo } from '@shared/domain/provider'
import {
  describeGenerationParams,
  generationParamSupport
} from '@shared/lib/chat-params'

function provider(
  id: string,
  adapter: AdapterKind
): Pick<ProviderInfo, 'id' | 'adapter'> {
  return { id, adapter }
}

const deepseek = provider('deepseek', 'openai-compatible')
const openai = provider('openai', 'openai')
const openrouter = provider('openrouter', 'openai-compatible')
const custom = provider('custom', 'openai-compatible')
const anthropic = provider('anthropic', 'anthropic')
const gemini = provider('gemini', 'gemini')

describe('generationParamSupport', () => {
  it('maps DeepSeek V4 thinking models to ignored temperature and sent effort', () => {
    expect(generationParamSupport(deepseek, 'deepseek-flash')).toEqual({
      temperature: 'ignored',
      reasoningEffort: 'sent',
      maxTokensAlwaysSent: false
    })
    expect(generationParamSupport(deepseek, 'deepseek-v4-pro')).toEqual({
      temperature: 'ignored',
      reasoningEffort: 'sent',
      maxTokensAlwaysSent: false
    })
  })

  it('keeps DeepSeek reasoner temperature ignored without sending effort', () => {
    expect(generationParamSupport(deepseek, 'deepseek-reasoner')).toEqual({
      temperature: 'ignored',
      reasoningEffort: 'ignored',
      maxTokensAlwaysSent: false
    })
  })

  it('keeps legacy DeepSeek chat temperature and omits effort', () => {
    expect(generationParamSupport(deepseek, 'deepseek-chat')).toEqual({
      temperature: 'sent',
      reasoningEffort: 'ignored',
      maxTokensAlwaysSent: false
    })
  })

  it('maps OpenAI reasoning models and excludes -chat variants', () => {
    expect(generationParamSupport(openai, 'gpt-5')).toEqual({
      temperature: 'ignored',
      reasoningEffort: 'sent',
      maxTokensAlwaysSent: false
    })
    expect(generationParamSupport(openai, 'gpt-5-chat-latest')).toEqual({
      temperature: 'sent',
      reasoningEffort: 'ignored',
      maxTokensAlwaysSent: false
    })
    expect(generationParamSupport(openai, 'gpt-4o')).toEqual({
      temperature: 'sent',
      reasoningEffort: 'ignored',
      maxTokensAlwaysSent: false
    })
  })

  it('handles OpenRouter model IDs with a vendor prefix', () => {
    expect(generationParamSupport(openrouter, 'openai/gpt-5')).toEqual({
      temperature: 'ignored',
      reasoningEffort: 'sent',
      maxTokensAlwaysSent: false
    })
  })

  it('keeps custom compatible endpoints conservative', () => {
    expect(generationParamSupport(custom, 'gpt-5')).toEqual({
      temperature: 'ignored',
      reasoningEffort: 'ignored',
      maxTokensAlwaysSent: false
    })
    expect(generationParamSupport(custom, 'some-model')).toEqual({
      temperature: 'sent',
      reasoningEffort: 'ignored',
      maxTokensAlwaysSent: false
    })
  })

  it('marks Anthropic max_tokens as always sent', () => {
    expect(generationParamSupport(anthropic, 'claude-opus-5-5')).toEqual({
      temperature: 'ignored',
      reasoningEffort: 'sent',
      maxTokensAlwaysSent: true
    })
    expect(generationParamSupport(anthropic, 'claude-test')).toEqual({
      temperature: 'ignored',
      reasoningEffort: 'ignored',
      maxTokensAlwaysSent: true
    })
  })

  it('only sends Gemini effort for 2.5 and 3 families', () => {
    expect(generationParamSupport(gemini, 'gemini-2.5-pro')).toEqual({
      temperature: 'sent',
      reasoningEffort: 'sent',
      maxTokensAlwaysSent: false
    })
    expect(generationParamSupport(gemini, 'gemini-1.5-pro')).toEqual({
      temperature: 'sent',
      reasoningEffort: 'ignored',
      maxTokensAlwaysSent: false
    })
  })

  it('returns unknown when provider or model is missing', () => {
    expect(generationParamSupport(null, null)).toEqual({
      temperature: 'unknown',
      reasoningEffort: 'unknown',
      maxTokensAlwaysSent: false
    })
    expect(generationParamSupport(deepseek, '')).toEqual({
      temperature: 'unknown',
      reasoningEffort: 'unknown',
      maxTokensAlwaysSent: false
    })
  })
})

describe('describeGenerationParams', () => {
  it('explains DeepSeek thinking-mode temperature and effort', () => {
    const note = describeGenerationParams(deepseek, 'deepseek-flash')

    expect(note).toContain('DeepSeek 思考模式不使用温度')
    expect(note).toContain('reasoning_effort')
    expect(note).toContain('最大输出自动表示不发送上限')
  })

  it('explains Anthropic temperature and mandatory max tokens', () => {
    const note = describeGenerationParams(anthropic, 'claude-opus-5-5')

    expect(note).toContain('Anthropic 不发送温度')
    expect(note).toContain('最大输出为必填')
  })

  it('explains the OpenAI highest-effort mapping', () => {
    const note = describeGenerationParams(openai, 'gpt-5')

    expect(note).toContain('推理模型不发送温度')
    expect(note).toContain('最高档映射为 high')
  })

  it('returns null without a provider or model', () => {
    expect(describeGenerationParams(null, null)).toBeNull()
    expect(describeGenerationParams(deepseek, undefined)).toBeNull()
  })
})
