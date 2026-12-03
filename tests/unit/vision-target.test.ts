import { describe, expect, it } from 'vitest'
import type {
  AdapterKind,
  Capability,
  ModelInfo,
  ProviderInfo
} from '@shared/domain/provider'
import { DEFAULT_SETTINGS } from '@shared/domain/settings'
import type { AppSettings } from '@shared/domain/settings'
import {
  NO_VISION_MESSAGE,
  isTextOnlyModel,
  matchModelId,
  modelMayReadImages,
  resolveVisionTarget
} from '@shared/lib/vision-target'

function model(
  id: string,
  capabilities: Capability[] = ['text', 'vision']
): ModelInfo {
  return { id, capabilities }
}

function provider(overrides: Partial<ProviderInfo> = {}): ProviderInfo {
  return {
    id: 'openai',
    label: 'OpenAI',
    adapter: 'openai' as AdapterKind,
    defaultBaseUrl: null,
    requiresKey: true,
    hasKey: true,
    models: [model('gpt-4o')],
    lastValidatedAt: null,
    ...overrides
  }
}

function settings(patch: Partial<AppSettings> = {}): AppSettings {
  return { ...DEFAULT_SETTINGS, ...patch }
}

const chat = { providerId: 'deepseek', model: 'deepseek-flash' }

describe('resolveVisionTarget', () => {
  it('uses a valid manual pair first', () => {
    const result = resolveVisionTarget(
      [provider()],
      settings({
        visionToolProviderId: 'openai',
        visionToolModel: 'gpt-4o'
      }),
      chat
    )
    expect(result.target).toEqual({
      providerId: 'openai',
      model: 'gpt-4o',
      source: 'setting'
    })
    expect(result.warning).toBeUndefined()
  })

  it('accepts an unknown manual model on a usable provider', () => {
    const result = resolveVisionTarget(
      [provider({ models: [model('gpt-4o')] })],
      settings({
        visionToolProviderId: 'openai',
        visionToolModel: 'my-relay-vl'
      }),
      chat
    )
    expect(result.target).toMatchObject({
      model: 'my-relay-vl',
      source: 'setting'
    })
  })

  it('provides an auto fallback when a manual target is valid', () => {
    const result = resolveVisionTarget(
      [
        provider({ models: [model('gpt-4o')] }),
        provider({
          id: 'gemini',
          label: 'Gemini',
          adapter: 'gemini',
          models: [model('gemini-2.5-pro')]
        })
      ],
      settings({
        visionToolProviderId: 'openai',
        visionToolModel: 'my-relay-vl'
      }),
      chat
    )
    expect(result.target).toMatchObject({
      providerId: 'openai',
      model: 'my-relay-vl',
      source: 'setting'
    })
    expect(result.fallback).toBeDefined()
    expect(result.fallback?.model).not.toBe('my-relay-vl')
  })

  it('falls back to auto when the manual model lacks vision', () => {
    const known = resolveVisionTarget(
      [
        provider({
          models: [model('text-only-model', ['text', 'text-only']), model('gpt-4o')]
        })
      ],
      settings({
        visionToolProviderId: 'openai',
        visionToolModel: 'text-only-model'
      }),
      chat
    )
    expect(known.target).toMatchObject({ model: 'gpt-4o', source: 'auto' })
    expect(known.warning).toContain('自动选择')
  })

  it('skips providers without keys or with unsupported adapters', () => {
    const result = resolveVisionTarget(
      [
        provider({ id: 'nokey', hasKey: false }),
        provider({
          id: 'custom',
          adapter: 'openai-compatible',
          hasKey: false,
          requiresKey: false
        })
      ],
      settings(),
      chat
    )
    expect(result.target).toEqual({
      providerId: 'custom',
      model: 'gpt-4o',
      source: 'auto'
    })
  })

  it('prefers the chat provider and its model', () => {
    const result = resolveVisionTarget(
      [
        provider({
          id: 'openai',
          models: [model('gpt-4o')]
        }),
        provider({
          id: 'qwen',
          adapter: 'openai-compatible',
          models: [model('qwen-vl-max')]
        })
      ],
      settings(),
      { providerId: 'qwen', model: 'qwen-vl-max' }
    )
    expect(result.target).toMatchObject({
      providerId: 'qwen',
      model: 'qwen-vl-max',
      source: 'auto'
    })
  })

  it('returns an actionable message when the chat model is text-only and no vision model exists', () => {
    const result = resolveVisionTarget(
      [
        provider({
          id: 'deepseek',
          adapter: 'openai-compatible',
          models: [model('deepseek-chat', ['text', 'text-only'])]
        })
      ],
      settings(),
      { providerId: 'deepseek', model: 'deepseek-chat' }
    )
    expect(result.target).toBeNull()
    expect(result.message).toBe(NO_VISION_MESSAGE)
  })

  it('accepts a manual pair when the catalog is unavailable', () => {
    const result = resolveVisionTarget(
      [],
      settings({
        visionToolProviderId: 'openai',
        visionToolModel: 'gpt-4o'
      }),
      chat
    )
    expect(result.target).toMatchObject({ source: 'setting' })
  })

  it('warns on a half-configured pair and auto-selects', () => {
    const result = resolveVisionTarget(
      [provider()],
      settings({ visionToolProviderId: 'openai', visionToolModel: null }),
      chat
    )
    expect(result.warning).toContain('成对')
    expect(result.target).toMatchObject({ providerId: 'openai', source: 'auto' })
  })

  it('normalizes a model label to its real id', () => {
    const openai = provider({
      models: [
        {
          id: 'gpt-4o',
          label: 'GPT-4o Vision',
          capabilities: ['text', 'vision']
        }
      ]
    })
    expect(matchModelId(openai, 'GPT-4o Vision')).toBe('gpt-4o')
    expect(matchModelId(openai, 'gpt-4o vision')).toBe('gpt-4o')
    expect(matchModelId(openai, 'missing')).toBeUndefined()
  })

  it('tries official DeepSeek vision only when it is the only option', () => {
    const deepseek = provider({
      id: 'deepseek',
      label: 'DeepSeek',
      adapter: 'openai-compatible',
      defaultBaseUrl: 'https://api.deepseek.com/v1',
      models: [model('deepseek-v4-pro', ['text', 'tools', 'vision'])]
    })
    const result = resolveVisionTarget([deepseek], settings(), chat)
    expect(result.target).toMatchObject({
      providerId: 'deepseek',
      model: 'deepseek-v4-pro',
      source: 'auto'
    })
  })

  it('prefers a real non-DeepSeek vision provider over official DeepSeek', () => {
    const deepseek = provider({
      id: 'deepseek',
      label: 'DeepSeek',
      adapter: 'openai-compatible',
      defaultBaseUrl: 'https://api.deepseek.com/v1',
      models: [model('deepseek-v4-pro', ['text', 'tools', 'vision'])]
    })
    const openai = provider()
    const result = resolveVisionTarget([deepseek, openai], settings(), chat)
    expect(result.target).toMatchObject({ providerId: 'openai' })
    expect(result.warning).toBeUndefined()
  })

  it('maps the DeepSeek label and uses the manually configured chat model', () => {
    const deepseek = provider({
      id: 'deepseek',
      label: 'DeepSeek',
      adapter: 'openai-compatible',
      defaultBaseUrl: 'https://api.deepseek.com/v1',
      models: [
        {
          id: 'deepseek-flash',
          label: 'DeepSeek-V4.1-Flash',
          capabilities: ['text', 'tools']
        },
        {
          id: 'deepseek-v4-pro',
          label: 'DeepSeek-V4-Pro',
          capabilities: ['text', 'tools', 'vision']
        }
      ]
    })
    const result = resolveVisionTarget(
      [deepseek],
      settings({
        visionToolProviderId: 'deepseek',
        visionToolModel: 'DeepSeek-V4.1-Flash'
      }),
      chat
    )
    expect(result.target).toMatchObject({
      providerId: 'deepseek',
      model: 'deepseek-flash',
      source: 'setting'
    })
    // 未声明 vision 但未标记纯文本，按原样发送图片；视觉模型作为备用。
    expect(result.fallback).toMatchObject({
      providerId: 'deepseek',
      model: 'deepseek-v4-pro'
    })
    expect(result.warning).toBeUndefined()
  })

  it('uses a non-vision chat model when no vision-tagged model exists', () => {
    const deepseek = provider({
      id: 'deepseek',
      adapter: 'openai-compatible',
      models: [
        {
          id: 'deepseek-flash',
          label: 'DeepSeek-V4.1-Flash',
          capabilities: ['text', 'tools']
        }
      ]
    })
    const result = resolveVisionTarget([deepseek], settings(), chat)
    expect(result.target).toMatchObject({
      providerId: 'deepseek',
      model: 'deepseek-flash',
      source: 'auto'
    })
    expect(result.message).toBeUndefined()
  })

  it('prefers a vision-tagged model over an unknown-capability model', () => {
    const deepseek = provider({
      id: 'deepseek',
      adapter: 'openai-compatible',
      models: [model('deepseek-flash', ['text', 'tools'])]
    })
    const openai = provider()
    const result = resolveVisionTarget([deepseek, openai], settings(), chat)
    expect(result.target).toMatchObject({
      providerId: 'openai',
      model: 'gpt-4o',
      source: 'auto'
    })
  })

  it('falls back to the chat model when the catalog does not list it', () => {
    const deepseek = provider({
      id: 'deepseek',
      adapter: 'openai-compatible',
      models: [model('deepseek-chat', ['text', 'text-only'])]
    })
    const result = resolveVisionTarget([deepseek], settings(), chat)
    expect(result.target).toMatchObject({
      providerId: 'deepseek',
      model: 'deepseek-flash',
      source: 'auto'
    })
  })

  it('does not use a generation-only model as a vision target', () => {
    const deepseek = provider({
      id: 'deepseek',
      adapter: 'openai-compatible',
      models: [
        model('imagen-4', ['image-gen']),
        model('deepseek-flash', ['text', 'tools'])
      ]
    })
    const result = resolveVisionTarget([deepseek], settings(), chat)
    expect(result.target).toMatchObject({ model: 'deepseek-flash' })
  })

  it('identifies text-only and image-capable models', () => {
    expect(isTextOnlyModel(model('deepseek-chat', ['text', 'text-only']))).toBe(true)
    expect(isTextOnlyModel(model('deepseek-flash', ['text', 'tools']))).toBe(false)
    expect(modelMayReadImages(model('deepseek-flash', ['text', 'tools']))).toBe(true)
    expect(modelMayReadImages(model('deepseek-chat', ['text', 'text-only']))).toBe(false)
    expect(modelMayReadImages(model('custom', []))).toBe(true)
  })

  it('never falls back to a text-only chat model', () => {
    const result = resolveVisionTarget(
      [
        provider({
          id: 'deepseek',
          adapter: 'openai-compatible',
          models: [model('deepseek-chat', ['text', 'text-only'])]
        })
      ],
      settings(),
      { providerId: 'deepseek', model: 'deepseek-chat' }
    )
    expect(result.target).toBeNull()
  })
})
