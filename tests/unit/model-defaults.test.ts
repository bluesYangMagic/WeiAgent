import { describe, expect, it } from 'vitest'
import type { ModelInfo } from '@shared/domain/provider'
import {
  isChatModel,
  modelFamily,
  modelVersion,
  newerModelFor,
  pickDefaultModel,
  pickPreferredModelId,
  scoreDefaultModel
} from '@shared/lib/model'

function model(id: string, capabilities: ModelInfo['capabilities'] = []): ModelInfo {
  return { id, capabilities }
}

function labeled(
  id: string,
  label: string,
  capabilities: ModelInfo['capabilities'] = ['text', 'tools'],
  overridden = false
): ModelInfo {
  return {
    id,
    label,
    capabilities,
    ...(overridden ? { capabilitiesOverridden: true } : {})
  }
}

describe('isChatModel', () => {
  it('rejects embedding, speech and generation model families', () => {
    for (const id of [
      'text-embedding-3-large',
      'whisper-1',
      'tts-1',
      'dall-e-3',
      'gpt-image-1',
      'sora-2',
      'veo-3',
      'seedream-4',
      'flux-pro'
    ]) {
      expect(isChatModel(model(id, ['text']))).toBe(false)
    }
  })

  it('rejects models that only declare a generation capability', () => {
    expect(isChatModel(model('my-image-model', ['image-gen']))).toBe(false)
    expect(isChatModel(model('my-video-model', ['video-gen']))).toBe(false)
  })

  it('keeps unknown and dual-purpose models as chat candidates', () => {
    expect(isChatModel(model('custom-model'))).toBe(true)
    expect(isChatModel(model('gemini-2.5-flash-image', ['text', 'image-gen']))).toBe(true)
  })
})

describe('pickDefaultModel', () => {
  it('prefers a multimodal mainstream model over alphabetical order', () => {
    const picked = pickDefaultModel({
      models: [
        model('a-custom-model', ['text']),
        model('gpt-4o-mini', ['text', 'vision']),
        model('claude-opus-4', ['text', 'vision', 'reasoning']),
        model('text-embedding-3-large', ['text'])
      ]
    })
    expect(picked?.id).toBe('claude-opus-4')
  })

  it('skips non-chat models entirely', () => {
    const picked = pickDefaultModel({
      models: [model('dall-e-3', ['image-gen']), model('text-embedding-3-small', ['text'])]
    })
    expect(picked).toBeNull()
  })

  it('keeps list order when scores tie', () => {
    const picked = pickDefaultModel({
      models: [model('first-model', ['text']), model('second-model', ['text'])]
    })
    expect(picked?.id).toBe('first-model')
  })

  it('deprioritizes light and preview variants', () => {
    const picked = pickDefaultModel({
      models: [
        model('gpt-5-mini', ['text']),
        model('gpt-5', ['text']),
        model('gpt-5-preview', ['text'])
      ]
    })
    expect(picked?.id).toBe('gpt-5')
  })

  it('returns null for an empty list', () => {
    expect(pickDefaultModel({ models: [] })).toBeNull()
  })
})

describe('scoreDefaultModel', () => {
  it('scores non-chat models below any chat model', () => {
    expect(scoreDefaultModel(model('dall-e-3', ['image-gen']))).toBe(-1000)
    expect(scoreDefaultModel(model('plain-model', ['text']))).toBeGreaterThan(-1000)
  })
})

describe('modelVersion', () => {
  it('parses versions from labels and ids', () => {
    expect(modelVersion(labeled('deepseek-flash', 'DeepSeek-V4.1-Flash'))).toBeCloseTo(4.01)
    expect(modelVersion(labeled('deepseek-v4-pro', 'DeepSeek-V4-Pro'))).toBeCloseTo(4)
    expect(modelVersion(labeled('gpt-5', 'GPT-5'))).toBeCloseTo(5)
    expect(modelVersion(labeled('gpt-4o', 'GPT-4o'))).toBeCloseTo(4)
    expect(modelVersion(labeled('claude-sonnet-4-5', 'Claude Sonnet 4.5'))).toBeCloseTo(4.05)
    expect(modelVersion(labeled('qwen2.5-72b', 'Qwen2.5-72B'))).toBeCloseTo(2.05)
    expect(modelVersion(labeled('llama-3.1-405b', 'Llama 3.1 405B'))).toBeCloseTo(3.01)
    expect(modelVersion(labeled('gemini-2.5-pro', 'Gemini 2.5 Pro'))).toBeCloseTo(2.05)
    expect(modelVersion(labeled('o3', 'o3'))).toBeCloseTo(3)
  })

  it('rejects date-like and size-like numbers', () => {
    expect(modelVersion(labeled('mistral-large-2411', 'Mistral Large 2411'))).toBeNull()
    expect(modelVersion(labeled('llama-405b', 'Llama 405B'))).toBeNull()
    expect(modelVersion(labeled('custom-model', 'Custom Model'))).toBeNull()
  })

  it('falls back to the id when the label has no version', () => {
    expect(modelVersion({ id: 'gemini-3-pro' })).toBeCloseTo(3)
  })
})

describe('modelFamily', () => {
  it('groups versioned models into stable families', () => {
    expect(modelFamily(labeled('gpt-5', 'GPT-5'))).toBe('gpt')
    expect(modelFamily(labeled('gpt-4o', 'GPT-4o'))).toBe('gpt')
    expect(modelFamily(labeled('claude-sonnet-4-5', 'Claude Sonnet 4.5'))).toBe('claude')
    expect(modelFamily(labeled('deepseek-v4-pro', 'DeepSeek-V4-Pro'))).toBe('deepseek')
    expect(modelFamily(labeled('o3', 'o3'))).toBe('o')
    expect(modelFamily(labeled('mistral-large-2411', 'Mistral Large'))).toBe('mistral')
  })

  it('returns null for unknown families', () => {
    expect(modelFamily(labeled('my-model', 'My Model'))).toBeNull()
  })
})

describe('pickPreferredModelId', () => {
  const deepseek = {
    models: [
      labeled('deepseek-flash', 'DeepSeek-V4.1-Flash'),
      labeled('deepseek-v4-pro', 'DeepSeek-V4-Pro', ['text', 'tools', 'vision'], true)
    ]
  }

  it('keeps a saved high-tier model instead of downgrading to flash', () => {
    expect(pickPreferredModelId(deepseek, 'deepseek-v4-pro', true)).toBe(
      'deepseek-v4-pro'
    )
  })

  it('keeps the high-tier choice regardless of list order', () => {
    const reordered = {
      models: [
        labeled('deepseek-v4-pro', 'DeepSeek-V4-Pro', ['text', 'tools', 'vision'], true),
        labeled('deepseek-flash', 'DeepSeek-V4.1-Flash')
      ]
    }
    expect(pickPreferredModelId(reordered, 'deepseek-v4-pro', true)).toBe(
      'deepseek-v4-pro'
    )
  })

  it('still upgrades a newer same-tier model', () => {
    const provider = {
      models: [labeled('gpt-4o', 'GPT-4o'), labeled('gpt-4.1', 'GPT-4.1')]
    }
    expect(pickPreferredModelId(provider, 'gpt-4o', true)).toBe('gpt-4.1')
  })

  it('still upgrades a small tier within its own line', () => {
    const provider = {
      models: [
        labeled('gpt-5-mini', 'GPT-5 Mini'),
        labeled('gpt-5.1-mini', 'GPT-5.1 Mini')
      ]
    }
    expect(pickPreferredModelId(provider, 'gpt-5-mini', true)).toBe('gpt-5.1-mini')
  })

  it('allows a high-tier model to upgrade to a newer neutral model', () => {
    const provider = {
      models: [labeled('gpt-5-pro', 'GPT-5 Pro'), labeled('gpt-5.1', 'GPT-5.1')]
    }
    expect(pickPreferredModelId(provider, 'gpt-5-pro', true)).toBe('gpt-5.1')
  })

  it('still upgrades a same-tier Claude model', () => {
    const provider = {
      models: [
        labeled('claude-sonnet-4-5', 'Claude Sonnet 4.5'),
        labeled('claude-sonnet-4', 'Claude Sonnet 4')
      ]
    }
    expect(pickPreferredModelId(provider, 'claude-sonnet-4', true)).toBe(
      'claude-sonnet-4-5'
    )
  })

  it('keeps the saved model when auto-latest is disabled', () => {
    expect(pickPreferredModelId(deepseek, 'deepseek-v4-pro', false)).toBe('deepseek-v4-pro')
    expect(pickPreferredModelId(deepseek, 'deepseek-flash', false)).toBe('deepseek-flash')
  })

  it('never downgrades a newer saved model to an older first item', () => {
    const provider = {
      models: [labeled('gpt-4o', 'GPT-4o', ['text', 'vision', 'tools']), labeled('gpt-5', 'GPT-5')]
    }
    expect(pickPreferredModelId(provider, 'gpt-5', true)).toBe('gpt-5')
  })

  it('keeps an explicit same-version choice', () => {
    const provider = {
      models: [labeled('gpt-5', 'GPT-5'), labeled('gpt-5-mini', 'GPT-5 Mini')]
    }
    expect(pickPreferredModelId(provider, 'gpt-5-mini', true)).toBe('gpt-5-mini')
  })

  it('preserves unknown custom ids and handles empty lists', () => {
    expect(pickPreferredModelId(deepseek, 'relay/custom-model', true)).toBe('relay/custom-model')
    expect(pickPreferredModelId({ models: [] }, 'relay/custom-model', true)).toBe(
      'relay/custom-model'
    )
    expect(pickPreferredModelId({ models: [] }, null, true)).toBeNull()
  })

  it('replaces a saved non-chat model and ignores all-non-chat lists', () => {
    const provider = {
      models: [labeled('dall-e-3', 'DALL·E 3', ['image-gen']), labeled('gpt-5', 'GPT-5')]
    }
    expect(pickPreferredModelId(provider, 'dall-e-3', true)).toBe('gpt-5')
    expect(
      pickPreferredModelId({ models: [labeled('dall-e-3', 'DALL·E 3', ['image-gen'])] }, null, true)
    ).toBeNull()
  })

  it('does not upgrade to preview or coder-only lines', () => {
    const preview = {
      models: [labeled('gpt-6-preview', 'GPT-6 Preview'), labeled('gpt-5', 'GPT-5')]
    }
    expect(pickPreferredModelId(preview, 'gpt-5', true)).toBe('gpt-5')

    const coder = {
      models: [
        labeled('qwen3-coder', 'Qwen3 Coder'),
        labeled('qwen2.5-72b', 'Qwen2.5-72B')
      ]
    }
    expect(pickPreferredModelId(coder, 'qwen2.5-72b', true)).toBe('qwen2.5-72b')
  })

  it('does not upgrade to a smaller parameter size', () => {
    const provider = {
      models: [
        labeled('llama-3.3-70b', 'Llama 3.3 70B'),
        labeled('llama-3.1-405b', 'Llama 3.1 405B')
      ]
    }
    expect(pickPreferredModelId(provider, 'llama-3.1-405b', true)).toBe('llama-3.1-405b')
  })

  it('does not drop auto-detected vision capabilities', () => {
    const provider = {
      models: [
        labeled('gpt-4.1-nano', 'GPT-4.1 Nano'),
        labeled('gpt-4o', 'GPT-4o', ['text', 'vision', 'tools'])
      ]
    }
    expect(pickPreferredModelId(provider, 'gpt-4o', true)).toBe('gpt-4o')
  })

  it('preserves overridden capabilities when guarding the upgrade', () => {
    const provider = {
      models: [
        labeled('gpt-4.1-nano', 'GPT-4.1 Nano'),
        labeled('gpt-4o', 'GPT-4o', ['text', 'vision', 'tools'], true)
      ]
    }
    expect(pickPreferredModelId(provider, 'gpt-4o', true)).toBe('gpt-4o')
  })

  it('never drops a manually marked image-generation capability', () => {
    const provider = {
      models: [
        labeled('gpt-4.1', 'GPT-4.1'),
        labeled('gpt-4o', 'GPT-4o', ['text', 'tools', 'image-gen'], true)
      ]
    }
    expect(pickPreferredModelId(provider, 'gpt-4o', true)).toBe('gpt-4o')
  })
})

describe('newerModelFor', () => {
  const provider = {
    models: [
      labeled('deepseek-flash', 'DeepSeek-V4.1-Flash'),
      labeled('deepseek-v4-pro', 'DeepSeek-V4-Pro', ['text', 'tools', 'vision'], true)
    ]
  }

  it('does not report a tier downgrade', () => {
    expect(newerModelFor(provider, 'deepseek-v4-pro')).toBeNull()
  })

  it('still reports a same-tier upgrade', () => {
    const sameTier = {
      models: [labeled('gpt-4o', 'GPT-4o'), labeled('gpt-4.1', 'GPT-4.1')]
    }
    expect(newerModelFor(sameTier, 'gpt-4o')?.id).toBe('gpt-4.1')
  })

  it('returns null for the newest or unknown current model', () => {
    expect(newerModelFor(provider, 'deepseek-flash')).toBeNull()
    expect(newerModelFor(provider, 'custom-model')).toBeNull()
  })
})
