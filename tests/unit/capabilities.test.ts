import { describe, expect, it } from 'vitest'
import type { Capability, ProviderInfo } from '@shared/domain/provider'
import {
  attachmentKindSupported,
  attachmentSupport,
  generationSupport,
  suggestGenerationModelsAcross,
  suggestModelsAcross,
  suggestModelsFor,
  unknownCapabilityWarning,
  unsupportedAttachmentKinds
} from '@shared/lib/capabilities'

function caps(...items: Capability[]): Capability[] {
  return items
}

describe('attachmentSupport', () => {
  it('allows attachments when the model is unknown', () => {
    // A free-text model absent from the provider list carries no modality
    // signal; the provider is the final judge.
    expect(attachmentSupport(undefined)).toEqual({
      images: true,
      videos: true,
      unknown: true
    })
    expect(attachmentSupport([])).toEqual({
      images: true,
      videos: true,
      unknown: true
    })
  })

  it('allows media with an unknown modality and flags it', () => {
    // `text,tools` only states what is known to be supported; it is not an
    // authoritative "no vision". Custom/relay vision models are often tagged
    // this way, so the provider remains the final judge.
    expect(attachmentSupport(caps('text', 'tools'))).toEqual({
      images: true,
      videos: true,
      unknown: true
    })
  })

  it('allows media for known vision models', () => {
    expect(attachmentSupport(caps('text', 'vision', 'video-frames'))).toEqual({
      images: true,
      videos: true,
      unknown: false
    })
    // Native video does not imply image understanding is confirmed.
    expect(attachmentSupport(caps('text', 'video-native'))).toEqual({
      images: true,
      videos: true,
      unknown: true
    })
  })

  it('blocks image and video for explicitly text-only models', () => {
    expect(attachmentSupport(caps('text', 'text-only'))).toEqual({
      images: false,
      videos: false,
      unknown: false
    })
  })

  it('treats text-only as authoritative when tags conflict', () => {
    expect(attachmentSupport(caps('text', 'vision', 'text-only'))).toEqual({
      images: false,
      videos: false,
      unknown: false
    })
  })
})

describe('generationSupport', () => {
  it('requires the matching generation tag for known models', () => {
    expect(generationSupport(caps('image-gen'), 'image')).toEqual({
      ok: true,
      unknown: false
    })
    expect(generationSupport(caps('image-gen'), 'video')).toEqual({
      ok: false,
      unknown: false
    })
    expect(generationSupport(caps('text', 'vision'), 'image')).toEqual({
      ok: false,
      unknown: false
    })
  })

  it('lets unknown models try', () => {
    expect(generationSupport(undefined, 'video')).toEqual({ ok: true, unknown: true })
  })
})

describe('suggestModelsFor', () => {
  const provider: ProviderInfo = {
    id: 'openai',
    label: 'OpenAI',
    adapter: 'openai',
    defaultBaseUrl: null,
    requiresKey: true,
    hasKey: true,
    lastValidatedAt: null,
    models: [
      { id: 'gpt-4o', capabilities: ['text', 'vision'] },
      { id: 'gpt-image-1', capabilities: ['image-gen'] },
      { id: 'dall-e-3', capabilities: ['image-gen'] },
      { id: 'sora-2', capabilities: ['video-gen'] }
    ]
  }

  it('returns only models with the requested capability', () => {
    expect(suggestModelsFor(provider, 'image').map((item) => item.id)).toEqual([
      'gpt-image-1',
      'dall-e-3'
    ])
    expect(suggestModelsFor(provider, 'video').map((item) => item.id)).toEqual(['sora-2'])
  })

  it('respects the limit and tolerates a missing provider', () => {
    expect(suggestModelsFor(provider, 'image', 1).map((item) => item.id)).toEqual([
      'gpt-image-1'
    ])
    expect(suggestModelsFor(undefined, 'image')).toEqual([])
  })
})

describe('suggestGenerationModelsAcross', () => {
  const makeProvider = (
    id: string,
    label: string,
    models: ProviderInfo['models'],
    options: { hasKey?: boolean; baseUrl?: string | null; defaultBaseUrl?: string | null } = {}
  ): ProviderInfo => ({
    id,
    label,
    adapter: 'openai-compatible',
    defaultBaseUrl: options.defaultBaseUrl ?? null,
    baseUrl: options.baseUrl,
    requiresKey: true,
    hasKey: options.hasKey ?? true,
    lastValidatedAt: null,
    models
  })

  const officialDeepSeek = makeProvider(
    'deepseek',
    'DeepSeek',
    [{ id: 'deepseek-flash', capabilities: ['text', 'tools', 'image-gen'] }],
    { baseUrl: 'https://api.deepseek.com/v1' }
  )
  const openai = makeProvider('openai', 'OpenAI', [
    { id: 'gpt-image-1', capabilities: ['image-gen'] },
    { id: 'dall-e-3', capabilities: ['image-gen'] },
    { id: 'sora-2', capabilities: ['video-gen'] }
  ])
  const gemini = makeProvider(
    'gemini',
    'Google Gemini',
    [
      { id: 'gemini-2.5-flash-image', capabilities: ['text', 'vision', 'image-gen'] },
      { id: 'veo-3', capabilities: ['video-gen'] }
    ],
    { defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta' }
  )
  const relay = makeProvider(
    'relay',
    'Relay',
    [{ id: 'relay-image', capabilities: ['image-gen'] }],
    { baseUrl: 'https://relay.example.com/v1' }
  )
  const unconfigured = makeProvider(
    'unconfigured',
    'Unconfigured',
    [{ id: 'gpt-image-1', capabilities: ['image-gen'] }],
    { hasKey: false }
  )

  it('excludes official DeepSeek, unconfigured providers and mismatched tags', () => {
    const suggestions = suggestGenerationModelsAcross(
      [officialDeepSeek, openai, gemini, relay, unconfigured],
      'image'
    )
    const ids = suggestions.map((item) => item.model.id)
    expect(ids).not.toContain('deepseek-flash')
    expect(ids).not.toContain('sora-2')
    expect(ids).not.toContain('veo-3')
    expect(ids).toContain('gpt-image-1')
    expect(ids).toContain('gemini-2.5-flash-image')
    expect(ids).toContain('relay-image')
  })

  it('ranks dual-purpose models ahead of generation-only models', () => {
    const suggestions = suggestGenerationModelsAcross(
      [officialDeepSeek, openai, gemini, relay],
      'image'
    )
    expect(suggestions[0]?.model.id).toBe('gemini-2.5-flash-image')
  })

  it('returns only video-gen models for video and respects the limit', () => {
    expect(
      suggestGenerationModelsAcross([openai, gemini], 'video').map(
        (item) => item.model.id
      )
    ).toEqual(['sora-2', 'veo-3'])
    expect(suggestGenerationModelsAcross([openai], 'image', 1)).toHaveLength(1)
  })
})

describe('attachmentKindSupported', () => {
  it('always allows documents: the sidecar turns them into text', () => {
    expect(attachmentKindSupported('document', caps('text', 'text-only'))).toBe(true)
    expect(attachmentKindSupported('document', [])).toBe(true)
  })

  it('lets unknown models try media', () => {
    expect(attachmentKindSupported('image', undefined)).toBe(true)
    expect(attachmentKindSupported('video', [])).toBe(true)
  })

  it('blocks only explicitly text-only models; unidentified modalities pass', () => {
    expect(attachmentKindSupported('image', caps('text', 'text-only'))).toBe(false)
    expect(attachmentKindSupported('video', caps('text', 'text-only'))).toBe(false)
    expect(attachmentKindSupported('image', caps('text', 'tools'))).toBe(true)
    expect(attachmentKindSupported('image', caps('text', 'vision'))).toBe(true)
    expect(attachmentKindSupported('video', caps('text', 'vision'))).toBe(true)
    expect(attachmentKindSupported('video', caps('video-frames'))).toBe(true)
    expect(attachmentKindSupported('video', caps('video-native'))).toBe(true)
  })
})

describe('unknownCapabilityWarning', () => {
  it('warns only when a modality tag is missing on a known, non-text-only model', () => {
    expect(unknownCapabilityWarning('image', caps('text', 'tools'))).toContain('图片')
    expect(unknownCapabilityWarning('video', caps('text', 'vision'))).toContain('视频')
    expect(unknownCapabilityWarning('image', caps('text', 'vision'))).toBeNull()
    expect(unknownCapabilityWarning('video', caps('text', 'video-frames'))).toBeNull()
    expect(unknownCapabilityWarning('image', caps('text', 'text-only'))).toBeNull()
    expect(unknownCapabilityWarning('image', undefined)).toBeNull()
    expect(unknownCapabilityWarning('document', caps('text', 'tools'))).toBeNull()
  })
})

describe('unsupportedAttachmentKinds', () => {
  it('returns distinct blocked kinds in display order and ignores documents', () => {
    expect(
      unsupportedAttachmentKinds(
        [{ kind: 'video' }, { kind: 'image' }, { kind: 'document' }, { kind: 'image' }],
        caps('text', 'text-only')
      )
    ).toEqual(['image', 'video'])
    expect(
      unsupportedAttachmentKinds([{ kind: 'document' }], caps('text', 'text-only'))
    ).toEqual([])
  })

  it('allows images for text-only models when a vision fallback is configured', () => {
    expect(
      unsupportedAttachmentKinds(
        [{ kind: 'image' }, { kind: 'video' }],
        caps('text', 'text-only'),
        { imageFallback: true }
      )
    ).toEqual(['video'])
    expect(
      unsupportedAttachmentKinds([{ kind: 'image' }], caps('text', 'text-only'), {
        imageFallback: true
      })
    ).toEqual([])
    // 未配置回退时仍然拦截
    expect(
      unsupportedAttachmentKinds([{ kind: 'image' }], caps('text', 'text-only'), {
        imageFallback: false
      })
    ).toEqual(['image'])
  })

  it('reports nothing when capabilities are unknown', () => {
    expect(
      unsupportedAttachmentKinds([{ kind: 'image' }, { kind: 'video' }], undefined)
    ).toEqual([])
  })
})

describe('suggestModelsAcross', () => {
  const providers: ProviderInfo[] = [
    {
      id: 'deepseek',
      label: 'DeepSeek',
      adapter: 'openai-compatible',
      defaultBaseUrl: null,
      requiresKey: true,
      hasKey: true,
      lastValidatedAt: null,
      models: [{ id: 'deepseek-v4-pro', capabilities: ['text', 'tools'] }]
    },
    {
      id: 'openai',
      label: 'OpenAI',
      adapter: 'openai',
      defaultBaseUrl: null,
      requiresKey: true,
      hasKey: true,
      lastValidatedAt: null,
      models: [
        { id: 'gpt-4o', capabilities: ['text', 'vision'] },
        { id: 'sora-2', capabilities: ['video-gen'] }
      ]
    },
    {
      id: 'unconfigured',
      label: 'Unconfigured',
      adapter: 'gemini',
      defaultBaseUrl: null,
      requiresKey: true,
      hasKey: false,
      lastValidatedAt: null,
      models: [{ id: 'gemini-2.5-pro', capabilities: ['text', 'vision', 'video-native'] }]
    }
  ]

  it('finds a vision model across configured providers only', () => {
    expect(suggestModelsAcross(providers, 'image')).toEqual([
      expect.objectContaining({
        providerId: 'openai',
        providerLabel: 'OpenAI',
        model: expect.objectContaining({ id: 'gpt-4o' })
      })
    ])
  })

  it('offers native or frame-based video models and respects the limit', () => {
    expect(suggestModelsAcross(providers, 'video')).toEqual([])
    expect(suggestModelsAcross(providers, 'image', 1)).toHaveLength(1)
    expect(
      suggestModelsAcross(
        [{ ...providers[2]!, hasKey: true }],
        'video'
      ).map((item) => item.model.id)
    ).toEqual(['gemini-2.5-pro'])
  })
})
