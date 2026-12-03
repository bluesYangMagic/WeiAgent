import { describe, expect, it } from 'vitest'
import { LIMITS, SKILL_LIMITS } from '@shared/constants/limits'
import {
  attachmentUploadSchema,
  chatRegenerateSchema,
  chatSendSchema,
  codeChatSendSchema,
  codeChatSetModeSchema,
  conversationModelSchema,
  conversationSkillsSchema,
  copyTextSchema,
  generationCancelSchema,
  generationRetrySchema,
  generationStartSchema,
  messageFeedbackSchema,
  providerCapabilitiesSchema,
  providerSetKeySchema,
  providerTestSchema,
  saveMediaSchema,
  saveTextSchema,
  settingsSetSchema,
  skillSaveSchema,
  workspaceExportSchema,
  workspaceSendSchema,
  workspaceSkillsSchema,
  zoomSchema
} from '@shared/ipc/contracts'

describe('chatSendSchema', () => {
  it('accepts a text message', () => {
    const parsed = chatSendSchema.parse({
      requestId: 'r1',
      conversationId: 'c1',
      providerId: 'openai',
      model: 'gpt-4o-mini',
      content: '你好'
    })
    expect(parsed.attachmentIds).toEqual([])
  })

  it('accepts an attachment-only message', () => {
    const parsed = chatSendSchema.parse({
      requestId: 'r1',
      conversationId: 'c1',
      providerId: 'openai',
      model: 'gpt-4o-mini',
      content: '   ',
      attachmentIds: ['a'.repeat(32)]
    })
    expect(parsed.attachmentIds).toHaveLength(1)
  })

  it('rejects a message with neither text nor attachments', () => {
    const result = chatSendSchema.safeParse({
      requestId: 'r1',
      conversationId: 'c1',
      providerId: 'openai',
      model: 'gpt-4o-mini',
      content: '   ',
      attachmentIds: []
    })
    expect(result.success).toBe(false)
  })

  it('caps attachments at eight', () => {
    const result = chatSendSchema.safeParse({
      requestId: 'r1',
      conversationId: 'c1',
      providerId: 'openai',
      model: 'gpt-4o-mini',
      content: 'hi',
      attachmentIds: Array.from({ length: 9 }, (_, index) => `id-${index}`)
    })
    expect(result.success).toBe(false)
  })

  it('accepts generation parameters within range', () => {
    const parsed = chatSendSchema.parse({
      requestId: 'r1',
      conversationId: 'c1',
      providerId: 'openai',
      model: 'gpt-4o-mini',
      content: 'hi',
      options: { temperature: 1.5, maxTokens: 16_384, reasoningEffort: 'high' }
    })
    expect(parsed.options).toEqual({
      temperature: 1.5,
      maxTokens: 16_384,
      reasoningEffort: 'high'
    })
  })

  it('rejects out-of-range or unknown generation parameters', () => {
    const base = {
      requestId: 'r1',
      conversationId: 'c1',
      providerId: 'openai',
      model: 'gpt-4o-mini',
      content: 'hi'
    }
    for (const options of [
      { temperature: -0.1 },
      { temperature: 2.1 },
      { maxTokens: 0 },
      { maxTokens: 1.5 },
      { maxTokens: 1_000_001 },
      { reasoningEffort: 'extreme' }
    ]) {
      expect(chatSendSchema.safeParse({ ...base, options }).success).toBe(false)
    }
  })
})

describe('provider contracts', () => {
  it('allows an empty key so a stored key can be reused', () => {
    expect(
      providerSetKeySchema.safeParse({ providerId: 'deepseek', apiKey: '' }).success
    ).toBe(true)
  })

  it('accepts a custom base URL', () => {
    expect(
      providerSetKeySchema.safeParse({
        providerId: 'custom',
        apiKey: 'sk-x',
        baseUrl: 'https://gateway.example.com/v1'
      }).success
    ).toBe(true)
  })

  it('rejects a malformed base URL', () => {
    expect(
      providerTestSchema.safeParse({ providerId: 'openai', baseUrl: 'not a url' }).success
    ).toBe(false)
  })

  it('accepts an empty base URL to reset to the provider default', () => {
    expect(
      providerSetKeySchema.safeParse({ providerId: 'deepseek', apiKey: '', baseUrl: '' }).success
    ).toBe(true)
  })

  it('rejects non-http base URLs', () => {
    expect(
      providerTestSchema.safeParse({ providerId: 'openai', baseUrl: 'ftp://gateway.test/v1' })
        .success
    ).toBe(false)
  })

  it('accepts an optional model ID for probing', () => {
    const parsed = providerTestSchema.parse({
      providerId: 'custom',
      apiKey: '',
      baseUrl: 'https://gateway.test/v1',
      model: 'my-model'
    })
    expect(parsed.model).toBe('my-model')
  })
})

describe('settingsSetSchema', () => {
  it('accepts a partial patch', () => {
    expect(settingsSetSchema.safeParse({ sendOnEnter: false }).success).toBe(true)
  })

  it('accepts nullable proxy and default model', () => {
    expect(
      settingsSetSchema.safeParse({
        proxyMode: 'custom',
        proxyUrl: null,
        defaultProviderId: null,
        defaultModel: null
      }).success
    ).toBe(true)
  })

  it('rejects an empty patch', () => {
    expect(settingsSetSchema.safeParse({}).success).toBe(false)
  })

  it('rejects unknown proxy modes', () => {
    expect(settingsSetSchema.safeParse({ proxyMode: 'wireguard' }).success).toBe(false)
  })

  it('accepts assistant prompt and generation defaults', () => {
    const parsed = settingsSetSchema.parse({
      useDefaultSystemPrompt: false,
      temperature: null,
      maxTokens: 8192,
      reasoningEffort: 'max'
    })
    expect(parsed).toEqual({
      useDefaultSystemPrompt: false,
      temperature: null,
      maxTokens: 8192,
      reasoningEffort: 'max'
    })
  })

  it('rejects invalid generation defaults', () => {
    expect(settingsSetSchema.safeParse({ temperature: 3 }).success).toBe(false)
    expect(settingsSetSchema.safeParse({ maxTokens: 0 }).success).toBe(false)
    expect(settingsSetSchema.safeParse({ reasoningEffort: 'huge' }).success).toBe(false)
  })

  it('accepts and validates the image tool model settings', () => {
    expect(
      settingsSetSchema.safeParse({
        imageToolProviderId: 'openai',
        imageToolModel: 'gpt-image-1'
      }).success
    ).toBe(true)
    expect(
      settingsSetSchema.safeParse({
        imageToolProviderId: null,
        imageToolModel: null
      }).success
    ).toBe(true)
    expect(settingsSetSchema.safeParse({ imageToolProviderId: 42 }).success).toBe(false)
    expect(
      settingsSetSchema.safeParse({ imageToolModel: 'x'.repeat(201) }).success
    ).toBe(false)
  })

  it('accepts and validates the vision tool model settings', () => {
    expect(
      settingsSetSchema.safeParse({
        visionToolProviderId: 'openai',
        visionToolModel: 'gpt-4o'
      }).success
    ).toBe(true)
    expect(
      settingsSetSchema.safeParse({
        visionToolProviderId: null,
        visionToolModel: null
      }).success
    ).toBe(true)
    expect(settingsSetSchema.safeParse({ visionToolProviderId: 42 }).success).toBe(false)
    expect(
      settingsSetSchema.safeParse({ visionToolModel: 'x'.repeat(201) }).success
    ).toBe(false)
  })

  it('accepts the auto-latest model flag only as a boolean', () => {
    expect(settingsSetSchema.safeParse({ autoLatestModel: true }).success).toBe(true)
    expect(settingsSetSchema.safeParse({ autoLatestModel: false }).success).toBe(true)
    expect(settingsSetSchema.safeParse({ autoLatestModel: 'yes' }).success).toBe(false)
  })

  it('validates the UI scale range', () => {
    expect(settingsSetSchema.safeParse({ uiScale: 1.25 }).success).toBe(true)
    expect(settingsSetSchema.safeParse({ uiScale: 0.5 }).success).toBe(false)
    expect(settingsSetSchema.safeParse({ uiScale: 2 }).success).toBe(false)
  })

  it('accepts only canvas or code as the workspace pane', () => {
    expect(settingsSetSchema.safeParse({ workspacePane: 'canvas' }).success).toBe(true)
    expect(settingsSetSchema.safeParse({ workspacePane: 'code' }).success).toBe(true)
    expect(settingsSetSchema.safeParse({ workspacePane: 'chat' }).success).toBe(false)
  })
})

describe('zoomSchema', () => {
  it('accepts the supported range', () => {
    for (const scale of [0.75, 1, 1.25, 1.5]) {
      expect(zoomSchema.safeParse({ scale }).success).toBe(true)
    }
  })

  it('rejects out-of-range and non-numeric values', () => {
    for (const scale of [0.5, 1.51, Number.NaN, '1.2']) {
      expect(zoomSchema.safeParse({ scale }).success).toBe(false)
    }
  })
})

describe('generation contracts', () => {
  const base = {
    requestId: 'r1',
    conversationId: 'c1',
    providerId: 'openai',
    model: 'dall-e-3',
    prompt: '一只猫'
  }

  it('accepts image and video requests with valid parameters', () => {
    expect(
      generationStartSchema.safeParse({ ...base, kind: 'image', size: '1024x1024' }).success
    ).toBe(true)
    expect(
      generationStartSchema.safeParse({
        ...base,
        model: 'sora-2',
        kind: 'video',
        size: '1280x720',
        durationSeconds: 8
      }).success
    ).toBe(true)
  })

  it('rejects unsupported sizes, durations and empty prompts', () => {
    expect(
      generationStartSchema.safeParse({ ...base, kind: 'image', size: '999x999' }).success
    ).toBe(false)
    expect(
      generationStartSchema.safeParse({
        ...base,
        kind: 'video',
        durationSeconds: 7
      }).success
    ).toBe(false)
    expect(
      generationStartSchema.safeParse({ ...base, kind: 'image', durationSeconds: 8 }).success
    ).toBe(false)
    expect(generationStartSchema.safeParse({ ...base, prompt: '   ', kind: 'image' }).success).toBe(
      false
    )
    expect(generationStartSchema.safeParse({ ...base, kind: 'audio' }).success).toBe(false)
  })

  it('validates retry, cancel and save-media payloads', () => {
    expect(
      generationRetrySchema.safeParse({
        requestId: 'r2',
        conversationId: 'c1',
        assistantMessageId: 'a1'
      }).success
    ).toBe(true)
    expect(generationCancelSchema.safeParse({ requestId: '' }).success).toBe(false)
    expect(saveMediaSchema.safeParse({ attachmentId: 'a'.repeat(32) }).success).toBe(true)
  })
})

describe('providerCapabilitiesSchema', () => {
  it('accepts known capability tags, including generation', () => {
    const parsed = providerCapabilitiesSchema.parse({
      providerId: 'openai',
      modelId: 'gpt-image-1',
      capabilities: ['image-gen', 'vision']
    })
    expect(parsed.capabilities).toEqual(['image-gen', 'vision'])
    expect(
      providerCapabilitiesSchema.safeParse({
        providerId: 'openai',
        modelId: 'dall-e-3',
        capabilities: []
      }).success
    ).toBe(true)
  })

  it('rejects unknown tags and duplicate-overflow lists', () => {
    expect(
      providerCapabilitiesSchema.safeParse({
        providerId: 'openai',
        modelId: 'm1',
        capabilities: ['telepathy']
      }).success
    ).toBe(false)
    expect(
      providerCapabilitiesSchema.safeParse({
        providerId: 'openai',
        modelId: 'm1',
        capabilities: Array(11).fill('vision')
      }).success
    ).toBe(false)
  })
})

describe('conversationModelSchema', () => {
  it('requires a non-empty model', () => {
    expect(
      conversationModelSchema.safeParse({ id: 'c1', providerId: 'openai', model: '' }).success
    ).toBe(false)
  })
})

describe('message operation contracts', () => {
  it('accepts a regenerate request', () => {
    expect(
      chatRegenerateSchema.safeParse({
        requestId: 'r1',
        conversationId: 'c1',
        assistantMessageId: 'a1'
      }).success
    ).toBe(true)
  })

  it('rejects an empty regenerate identifier', () => {
    expect(
      chatRegenerateSchema.safeParse({
        requestId: 'r1',
        conversationId: 'c1',
        assistantMessageId: ''
      }).success
    ).toBe(false)
  })

  it('accepts nullable feedback and both values', () => {
    for (const feedback of ['like', 'dislike', null]) {
      expect(
        messageFeedbackSchema.safeParse({ messageId: 'a1', feedback }).success
      ).toBe(true)
    }
  })

  it('rejects unknown feedback values', () => {
    expect(
      messageFeedbackSchema.safeParse({ messageId: 'a1', feedback: 'love' }).success
    ).toBe(false)
  })

  it('rejects empty clipboard text and accepts a long reply', () => {
    expect(copyTextSchema.safeParse({ text: '' }).success).toBe(false)
    expect(copyTextSchema.safeParse({ text: 'x'.repeat(220_000) }).success).toBe(true)
    expect(copyTextSchema.safeParse({ text: 'x'.repeat(220_001) }).success).toBe(false)
  })
})

describe('saveTextSchema', () => {
  it('accepts a code payload with a suggested file name', () => {
    expect(
      saveTextSchema.safeParse({
        content: 'const x = 1',
        suggestedName: 'snippet.ts'
      }).success
    ).toBe(true)
  })

  it('rejects empty/oversized content and blank names', () => {
    expect(
      saveTextSchema.safeParse({ content: '', suggestedName: 'snippet.ts' }).success
    ).toBe(false)
    expect(
      saveTextSchema.safeParse({
        content: 'x'.repeat(LIMITS.maxCodeSaveChars + 1),
        suggestedName: 'snippet.ts'
      }).success
    ).toBe(false)
    expect(
      saveTextSchema.safeParse({ content: 'x', suggestedName: '   ' }).success
    ).toBe(false)
    expect(
      saveTextSchema.safeParse({ content: 'x', suggestedName: 'x'.repeat(121) }).success
    ).toBe(false)
  })
})

describe('attachmentUploadSchema', () => {
  it('accepts a Uint8Array payload', () => {
    const parsed = attachmentUploadSchema.parse({
      conversationId: 'c1',
      name: 'pasted.png',
      mime: 'image/png',
      data: new Uint8Array([1, 2, 3])
    })
    expect(parsed.data.byteLength).toBe(3)
  })

  it('accepts an ArrayBuffer payload', () => {
    expect(
      attachmentUploadSchema.safeParse({
        conversationId: 'c1',
        name: 'pasted.png',
        mime: 'image/png',
        data: new Uint8Array([1, 2, 3]).buffer
      }).success
    ).toBe(true)
  })

  it('rejects empty bytes', () => {
    expect(
      attachmentUploadSchema.safeParse({
        conversationId: 'c1',
        name: 'pasted.png',
        mime: 'image/png',
        data: new Uint8Array(0)
      }).success
    ).toBe(false)
  })

  it('rejects oversized bytes', () => {
    const huge = new Uint8Array(1)
    Object.defineProperty(huge, 'byteLength', {
      value: LIMITS.maxPastedVideoBytes + 1
    })
    expect(
      attachmentUploadSchema.safeParse({
        conversationId: 'c1',
        name: 'pasted.mp4',
        mime: 'video/mp4',
        data: huge
      }).success
    ).toBe(false)
  })

  it('rejects non-byte payloads', () => {
    expect(
      attachmentUploadSchema.safeParse({
        conversationId: 'c1',
        name: 'pasted.png',
        mime: 'image/png',
        data: 'not bytes'
      }).success
    ).toBe(false)
  })
})

describe('skill contracts', () => {
  it('validates name, instructions and tools', () => {
    expect(
      skillSaveSchema.parse({
        name: ' 审查 ',
        instructions: ' 先看正确性 ',
        tools: ['image']
      })
    ).toMatchObject({ name: '审查', instructions: '先看正确性', tools: ['image'] })
    expect(skillSaveSchema.safeParse({ name: '   ', instructions: 'x' }).success).toBe(
      false
    )
    expect(
      skillSaveSchema.safeParse({ name: 'x', instructions: 'y', tools: ['web'] })
        .success
    ).toBe(false)
    expect(
      skillSaveSchema.safeParse({ name: 'x'.repeat(61), instructions: 'y' }).success
    ).toBe(false)
  })

  it('accepts a null skillIds reset and bounds the list', () => {
    expect(
      conversationSkillsSchema.safeParse({
        conversationId: 'c1',
        skillIds: null
      }).success
    ).toBe(true)
    expect(
      conversationSkillsSchema.safeParse({
        conversationId: 'c1',
        skillIds: ['a', 'b']
      }).success
    ).toBe(true)
    expect(
      conversationSkillsSchema.safeParse({
        conversationId: 'c1',
        skillIds: Array.from({ length: 51 }, (_, index) => `s${index}`)
      }).success
    ).toBe(false)
  })
})

describe('workspaceSendSchema', () => {
  it('accepts text or a reference image', () => {
    expect(
      workspaceSendSchema.parse({
        workspaceId: 'w1',
        content: '做一张海报',
        baseRevision: 0
      }).content
    ).toBe('做一张海报')
    expect(
      workspaceSendSchema.safeParse({
        workspaceId: 'w1',
        content: '',
        baseRevision: 0,
        referenceAssetId: 'a'.repeat(32)
      }).success
    ).toBe(true)
  })

  it('rejects a message with neither text nor a reference', () => {
    expect(
      workspaceSendSchema.safeParse({
        workspaceId: 'w1',
        content: '   ',
        baseRevision: 0
      }).success
    ).toBe(false)
  })

  it('accepts an attachment-only message', () => {
    const parsed = workspaceSendSchema.parse({
      workspaceId: 'w1',
      content: '   ',
      baseRevision: 0,
      attachmentIds: ['a'.repeat(32)]
    })
    expect(parsed.attachmentIds).toHaveLength(1)
  })

  it('caps workspace attachments at eight', () => {
    const result = workspaceSendSchema.safeParse({
      workspaceId: 'w1',
      content: '',
      baseRevision: 0,
      attachmentIds: Array.from({ length: 9 }, (_, index) =>
        String(index).repeat(32)
      )
    })
    expect(result.success).toBe(false)
  })
})

describe('workspaceExportSchema', () => {
  it('defaults to PNG at 1x and clamps invalid scales', () => {
    const parsed = workspaceExportSchema.parse({ workspaceId: 'w1' })
    expect(parsed.format).toBe('png')
    expect(parsed.scale).toBe(1)
    expect(
      workspaceExportSchema.safeParse({
        workspaceId: 'w1',
        format: 'jpeg',
        scale: 5
      }).success
    ).toBe(false)
  })
})

describe('codeChatSendSchema', () => {
  it('accepts content with an optional active path', () => {
    expect(
      codeChatSendSchema.parse({ workspaceId: 'w1', content: '读取 src/a.ts' })
        .content
    ).toBe('读取 src/a.ts')
    expect(
      codeChatSendSchema.safeParse({
        workspaceId: 'w1',
        content: '改一下',
        activePath: 'src/a.ts'
      }).success
    ).toBe(true)
    expect(
      codeChatSendSchema.parse({
        workspaceId: 'w1',
        content: '改一下',
        mode: 'plan'
      }).mode
    ).toBe('plan')
  })

  it('rejects empty or overlong content', () => {
    expect(
      codeChatSendSchema.safeParse({ workspaceId: 'w1', content: '   ' }).success
    ).toBe(false)
    expect(
      codeChatSendSchema.safeParse({
        workspaceId: 'w1',
        content: 'x'.repeat(20_001)
      }).success
    ).toBe(false)
  })
})

describe('codeChatSetModeSchema', () => {
  it('accepts plan and auto', () => {
    expect(
      codeChatSetModeSchema.safeParse({ workspaceId: 'w1', mode: 'plan' })
        .success
    ).toBe(true)
    expect(
      codeChatSetModeSchema.safeParse({ workspaceId: 'w1', mode: 'auto' })
        .success
    ).toBe(true)
  })

  it('rejects an unknown mode', () => {
    expect(
      codeChatSetModeSchema.safeParse({ workspaceId: 'w1', mode: 'other' })
        .success
    ).toBe(false)
  })
})

describe('workspaceSkillsSchema', () => {
  it('accepts null or an array within the limit', () => {
    expect(
      workspaceSkillsSchema.parse({ workspaceId: 'w1', skillIds: null }).skillIds
    ).toBeNull()
    expect(
      workspaceSkillsSchema.parse({ workspaceId: 'w1', skillIds: ['a', 'b'] })
        .skillIds
    ).toEqual(['a', 'b'])
    expect(
      workspaceSkillsSchema.safeParse({
        workspaceId: 'w1',
        skillIds: Array.from({ length: SKILL_LIMITS.maxSkills }, (_, index) => `s${index}`)
      }).success
    ).toBe(true)
  })

  it('rejects more skills than the maximum', () => {
    expect(
      workspaceSkillsSchema.safeParse({
        workspaceId: 'w1',
        skillIds: Array.from(
          { length: SKILL_LIMITS.maxSkills + 1 },
          (_, index) => `s${index}`
        )
      }).success
    ).toBe(false)
  })
})
