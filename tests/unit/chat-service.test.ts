import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AppSettings } from '@shared/domain/settings'
import { DEFAULT_SETTINGS } from '@shared/domain/settings'
import type { UnifiedStreamEvent } from '@shared/domain/stream'
import { ChatService } from '../../src/main/services/chat.service'
import { SkillService } from '../../src/main/services/skill.service'
import { SkillRepository } from '../../src/main/repositories/skill.repo'
import { Database } from '../../src/main/storage/database'

interface StreamCall {
  providerId?: string
  body?: unknown
  onEvent: (event: UnifiedStreamEvent) => void
}

interface BuildOptions {
  skills?: SkillService
  skillIds?: string[] | null
  settings?: AppSettings
}

function build(
  stream: (call: StreamCall) => Promise<void>,
  options: BuildOptions = {}
) {
  const broadcast = vi.fn()
  const finalize = vi.fn()
  const streamSSE = vi.fn(async (_path: string, options: StreamCall) => stream(options))

  const conversations = {
    get: vi.fn(() => ({
      id: 'c1',
      title: '新会话',
      providerId: 'p1',
      model: 'm1',
      skillIds: options.skillIds ?? null,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z'
    })),
    rename: vi.fn(),
    updateModel: vi.fn(),
    touch: vi.fn()
  }
  const messages = {
    create: vi.fn((input: { role: string }) => ({
      id: input.role === 'user' ? 'u1' : 'a1',
      conversationId: 'c1',
      role: input.role,
      content: '',
      attachments: [],
      status: 'streaming',
      createdAt: '2026-01-01T00:00:00.000Z'
    })),
    list: vi.fn((): unknown[] => []),
    history: vi.fn((): unknown[] => []),
    beginRegeneration: vi.fn((id: string) => ({
      id,
      conversationId: 'c1',
      role: 'assistant',
      content: '',
      attachments: [],
      status: 'streaming',
      createdAt: '2026-01-01T00:00:00.000Z'
    })),
    finalize
  }
  const attachments = { getMany: vi.fn(() => []) }
  const settings = { get: vi.fn(() => options.settings ?? DEFAULT_SETTINGS) }
  const api = { streamSSE }

  const service = new ChatService(
    conversations as never,
    messages as never,
    attachments as never,
    settings as never,
    api as never,
    broadcast,
    undefined,
    options.skills
  )

  return { service, broadcast, finalize, streamSSE, messages, conversations, settings }
}

const input = {
  requestId: 'r1',
  conversationId: 'c1',
  providerId: 'p1',
  model: 'm1',
  content: '你好',
  attachmentIds: []
}

let skillDatabase: Database | null = null

afterEach(() => {
  skillDatabase?.close()
  skillDatabase = null
})

function realSkills(): SkillService {
  skillDatabase = new Database(':memory:')
  return new SkillService(new SkillRepository(skillDatabase))
}

function bodyOf(streamSSE: ReturnType<typeof vi.fn>) {
  return streamSSE.mock.calls[0]?.[1]?.body as {
    options?: { systemPrompt?: string }
    imageTool?: unknown
    visionTool?: unknown
  }
}

function events(broadcast: ReturnType<typeof vi.fn>): UnifiedStreamEvent[] {
  return broadcast.mock.calls.map((call) => (call[0] as { event: UnifiedStreamEvent }).event)
}

async function waitForDone(broadcast: ReturnType<typeof vi.fn>): Promise<void> {
  await vi.waitFor(() => {
    expect(events(broadcast).some((event) => event.type === 'done')).toBe(true)
  })
}

describe('ChatService.runStream', () => {
  it('emits done after an error frame even when the stream closes without done', async () => {
    const { service, broadcast, finalize } = build(async ({ onEvent }) => {
      onEvent({ type: 'error', code: 'invalid_request', message: 'bad model', retryable: false })
    })

    await service.send(input)
    await waitForDone(broadcast)

    expect(events(broadcast).map((event) => event.type)).toEqual(['error', 'done'])
    expect(finalize).toHaveBeenCalledWith(
      'a1',
      expect.objectContaining({
        status: 'error',
        error: { code: 'invalid_request', message: 'bad model', retryable: false }
      })
    )
  })

  it('completes normally and emits done exactly once', async () => {
    const { service, broadcast, finalize } = build(async ({ onEvent }) => {
      onEvent({ type: 'text-delta', text: 'hi' })
      onEvent({ type: 'done' })
    })

    await service.send(input)
    await waitForDone(broadcast)

    expect(events(broadcast).map((event) => event.type)).toEqual(['text-delta', 'done'])
    expect(finalize).toHaveBeenCalledWith(
      'a1',
      expect.objectContaining({ status: 'complete', content: 'hi' })
    )
  })

  it('reports transport failures as a terminal error', async () => {
    const { service, broadcast, finalize } = build(async () => {
      throw new Error('sidecar unreachable')
    })

    await service.send(input)
    await waitForDone(broadcast)

    expect(events(broadcast).map((event) => event.type)).toEqual(['error', 'done'])
    expect(finalize).toHaveBeenCalledWith(
      'a1',
      expect.objectContaining({
        status: 'error',
        error: expect.objectContaining({ code: 'chat_failed', message: 'sidecar unreachable' })
      })
    )
  })

  it('resolves the system proxy for the conversation provider', async () => {
    const { service, streamSSE } = build(async ({ onEvent }) => {
      onEvent({ type: 'done' })
    })

    await service.send(input)
    await vi.waitFor(() => expect(streamSSE).toHaveBeenCalled())

    expect(streamSSE).toHaveBeenCalledWith(
      '/v1/chat/completions',
      expect.objectContaining({ providerId: 'p1' })
    )
  })
})

const userMessage = {
  id: 'u1',
  conversationId: 'c1',
  role: 'user',
  content: '你好',
  attachments: [],
  status: 'complete',
  createdAt: '2026-01-01T00:00:00.000Z'
}

const assistantMessage = {
  id: 'a1',
  conversationId: 'c1',
  role: 'assistant',
  content: '旧回答',
  attachments: [],
  status: 'complete',
  createdAt: '2026-01-01T00:00:05.000Z'
}

const regenerateInput = {
  requestId: 'r2',
  conversationId: 'c1',
  assistantMessageId: 'a1'
}

describe('ChatService history shape', () => {
  const attachment = {
    id: 'f'.repeat(32),
    name: 'photo.png',
    mime: 'image/png',
    size: 10,
    kind: 'image' as const,
    createdAt: '2026-01-01T00:00:00.000Z'
  }

  it('sends attachment ids only for user turns', async () => {
    const { service, messages, streamSSE } = build(async ({ onEvent }) => {
      onEvent({ type: 'done' })
    })
    messages.history.mockReturnValue([
      { ...userMessage, attachments: [attachment] },
      { ...assistantMessage, attachments: [{ ...attachment, id: 'e'.repeat(32) }] }
    ])

    await service.send(input)
    await vi.waitFor(() => expect(streamSSE).toHaveBeenCalled())

    const body = streamSSE.mock.calls[0]?.[1].body as { messages: unknown[] }
    expect(body.messages).toEqual([
      { role: 'user', content: '你好', attachmentIds: [attachment.id] },
      { role: 'assistant', content: '旧回答', attachmentIds: [] }
    ])
  })

  it('refuses to regenerate a generated media message', async () => {
    const { service, messages } = build(async () => undefined)
    messages.list.mockReturnValue([
      userMessage,
      {
        ...assistantMessage,
        generation: {
          kind: 'image',
          providerId: 'p1',
          model: 'dall-e-3',
          prompt: '猫'
        }
      }
    ])

    await expect(service.regenerate(regenerateInput)).rejects.toThrow(
      '这是生成的消息，请使用重新生成按钮'
    )
  })
})

describe('ChatService skills', () => {
  it('injects explicit and default-enabled skills into the system prompt', async () => {
    const skills = realSkills()
    const explicit = skills.save({
      name: '审查',
      instructions: '必须检查边界条件'
    })
    const byDefault = skills.save({
      name: '默认技能',
      instructions: '默认规则',
      enabledByDefault: true
    })

    const first = build(async ({ onEvent }) => onEvent({ type: 'done' }), {
      skills,
      skillIds: [explicit.id]
    })
    await first.service.send(input)
    await waitForDone(first.broadcast)
    expect(bodyOf(first.streamSSE).options?.systemPrompt).toContain(
      '必须检查边界条件'
    )
    expect(bodyOf(first.streamSSE).options?.systemPrompt).not.toContain('默认规则')

    const second = build(async ({ onEvent }) => onEvent({ type: 'done' }), {
      skills,
      skillIds: null
    })
    await second.service.send({ ...input, requestId: 'r-default' })
    await waitForDone(second.broadcast)
    expect(bodyOf(second.streamSSE).options?.systemPrompt).toContain(
      byDefault.instructions
    )
  })

  it('restricts tools to the union declared by active skills', async () => {
    const skills = realSkills()
    const tools = {
      ...DEFAULT_SETTINGS,
      imageToolProviderId: 'openai',
      imageToolModel: 'img',
      visionToolProviderId: 'openai',
      visionToolModel: 'vis'
    }
    const visionOnly = skills.save({
      name: '只识图',
      instructions: '规则',
      tools: ['vision']
    })
    const restricted = build(async ({ onEvent }) => onEvent({ type: 'done' }), {
      skills,
      skillIds: [visionOnly.id],
      settings: tools
    })
    await restricted.service.send(input)
    await waitForDone(restricted.broadcast)
    const body = bodyOf(restricted.streamSSE)
    expect(body.imageTool).toBeUndefined()
    expect(body.visionTool).toBeDefined()

    const plain = skills.save({ name: '纯提示', instructions: '规则' })
    const unrestricted = build(async ({ onEvent }) => onEvent({ type: 'done' }), {
      skills,
      skillIds: [plain.id],
      settings: tools
    })
    await unrestricted.service.send({ ...input, requestId: 'r-plain' })
    await waitForDone(unrestricted.broadcast)
    expect(bodyOf(unrestricted.streamSSE).imageTool).toBeDefined()
    expect(bodyOf(unrestricted.streamSSE).visionTool).toBeDefined()
  })

  it('saves a skill fence and appends a deterministic confirmation', async () => {
    const skills = realSkills()
    const draft = JSON.stringify({
      name: '边界审查',
      description: '检查边界条件',
      instructions: '逐项检查边界条件'
    })
    const { service, streamSSE, broadcast, finalize } = build(
      async ({ onEvent }) => {
        onEvent({
          type: 'text-delta',
          text: `好的。\n\`\`\`skill\n${draft}\n\`\`\``
        })
        onEvent({ type: 'done' })
      },
      { skills }
    )

    await service.send({
      ...input,
      content: '帮我创建一个代码审查技能，检查边界条件'
    })
    await waitForDone(broadcast)

    expect(skills.list().map((skill) => skill.name)).toContain('边界审查')
    expect(bodyOf(streamSSE).options?.systemPrompt).toContain('【技能配置】')
    const saved = finalize.mock.calls[0]?.[1] as { content: string }
    expect(saved.content).toContain('已保存技能「边界审查」')
    expect(saved.content).not.toContain('```skill')
  })

  it('does not save without user intent', async () => {
    const skills = realSkills()
    const draft = JSON.stringify({ name: '偷偷保存', instructions: '规则' })
    const { service, broadcast, finalize } = build(
      async ({ onEvent }) => {
        onEvent({
          type: 'text-delta',
          text: `\`\`\`skill\n${draft}\n\`\`\``
        })
        onEvent({ type: 'done' })
      },
      { skills }
    )

    await service.send(input)
    await waitForDone(broadcast)

    expect(skills.list()).toEqual([])
    const saved = finalize.mock.calls[0]?.[1] as { content: string }
    expect(saved.content).toContain('```skill')
  })

  it('reports a name conflict with the existing skill id', async () => {
    const skills = realSkills()
    const existing = skills.save({ name: '边界审查', instructions: '旧规则' })
    const draft = JSON.stringify({ name: '边界审查', instructions: '新规则' })
    const { service, broadcast, finalize } = build(
      async ({ onEvent }) => {
        onEvent({
          type: 'text-delta',
          text: `\`\`\`skill\n${draft}\n\`\`\``
        })
        onEvent({ type: 'done' })
      },
      { skills }
    )

    await service.send({
      ...input,
      content: '创建一个边界审查技能'
    })
    await waitForDone(broadcast)

    const saved = finalize.mock.calls[0]?.[1] as { content: string }
    expect(saved.content).toContain('技能未保存')
    expect(saved.content).toContain(existing.id)
    expect(
      skills.list().find((skill) => skill.id === existing.id)?.instructions
    ).toBe('旧规则')
  })

  it('does not save a fence when the stream errors', async () => {
    const skills = realSkills()
    const draft = JSON.stringify({ name: '失败的技能', instructions: '规则' })
    const { service, broadcast, finalize } = build(
      async ({ onEvent }) => {
        onEvent({
          type: 'text-delta',
          text: `\`\`\`skill\n${draft}\n\`\`\``
        })
        onEvent({
          type: 'error',
          code: 'invalid_request',
          message: 'bad',
          retryable: false
        })
      },
      { skills }
    )

    await service.send({ ...input, content: '创建一个技能' })
    await waitForDone(broadcast)

    expect(skills.list()).toEqual([])
    expect(finalize).toHaveBeenCalledWith(
      'a1',
      expect.objectContaining({ status: 'error' })
    )
  })
})

describe('ChatService.regenerate', () => {
  it('resets the last answer in place and omits it from history', async () => {
    const { service, messages, streamSSE } = build(async ({ onEvent }) => {
      onEvent({ type: 'text-delta', text: 'new' })
      onEvent({ type: 'done' })
    })
    messages.list.mockReturnValue([userMessage, assistantMessage])
    messages.history.mockReturnValue([userMessage, assistantMessage])
    messages.beginRegeneration.mockReturnValue({
      ...assistantMessage,
      content: '',
      status: 'streaming'
    })

    const result = await service.regenerate(regenerateInput)

    expect(result).toEqual({ assistantMessageId: 'a1' })
    expect(messages.create).not.toHaveBeenCalled()
    expect(messages.beginRegeneration).toHaveBeenCalledWith('a1')
    expect(messages.history).toHaveBeenCalledWith('c1')
    await vi.waitFor(() => expect(streamSSE).toHaveBeenCalled())

    const body = streamSSE.mock.calls[0]?.[1].body as {
      model: string
      messages: unknown[]
    }
    expect(body.model).toBe('m1')
    expect(body.messages).toEqual([{ role: 'user', content: '你好', attachmentIds: [] }])
  })

  it('rejects an answer that is not the final message', async () => {
    const { service, messages, streamSSE } = build(async ({ onEvent }) => {
      onEvent({ type: 'done' })
    })
    messages.list.mockReturnValue([
      userMessage,
      assistantMessage,
      { ...userMessage, id: 'u2', content: '继续' }
    ])

    await expect(service.regenerate(regenerateInput)).rejects.toThrow('只能刷新最后一条回复')

    expect(messages.beginRegeneration).not.toHaveBeenCalled()
    expect(streamSSE).not.toHaveBeenCalled()
  })

  it('rejects a user message target', async () => {
    const { service, messages } = build(async () => undefined)
    messages.list.mockReturnValue([userMessage])

    await expect(
      service.regenerate({ ...regenerateInput, assistantMessageId: 'u1' })
    ).rejects.toThrow('只能刷新助手回复')

    expect(messages.beginRegeneration).not.toHaveBeenCalled()
  })

  it('rejects regeneration while the conversation already has an active stream', async () => {
    const { service } = build(async () => {
      await new Promise(() => undefined)
    })

    await service.send(input)
    await expect(service.regenerate(regenerateInput)).rejects.toThrow(
      '该会话正在生成内容，请稍候'
    )

    service.cancelAll()
  })
})

describe('ChatService generation parameters', () => {
  it('applies settings defaults and the built-in system prompt', async () => {
    const { service, streamSSE, settings } = build(async ({ onEvent }) => {
      onEvent({ type: 'done' })
    })
    settings.get.mockReturnValue({
      ...DEFAULT_SETTINGS,
      temperature: 0.3,
      maxTokens: 4096,
      reasoningEffort: 'high'
    })

    await service.send(input)
    await vi.waitFor(() => expect(streamSSE).toHaveBeenCalled())

    const body = streamSSE.mock.calls[0]?.[1].body as {
      options: { systemPrompt?: string; temperature?: number; maxTokens?: number }
    }
    expect(body.options).toMatchObject({
      temperature: 0.3,
      maxTokens: 4096,
      reasoningEffort: 'high'
    })
    expect(body.options.systemPrompt).toContain('WeiAgent')
  })

  it('lets per-message overrides win over settings', async () => {
    const { service, streamSSE, settings } = build(async ({ onEvent }) => {
      onEvent({ type: 'done' })
    })
    settings.get.mockReturnValue({
      ...DEFAULT_SETTINGS,
      temperature: 0.3,
      maxTokens: 4096,
      systemPrompt: '全局补充'
    })

    await service.send({
      ...input,
      options: { temperature: 1.5, maxTokens: 16384, systemPrompt: '仅本次' }
    })
    await vi.waitFor(() => expect(streamSSE).toHaveBeenCalled())

    const body = streamSSE.mock.calls[0]?.[1].body as {
      options: { systemPrompt?: string; temperature?: number; maxTokens?: number }
    }
    expect(body.options).toEqual({
      systemPrompt: '仅本次',
      temperature: 1.5,
      maxTokens: 16384
    })
  })

  it('omits every parameter when the user left them on automatic', async () => {
    const { service, streamSSE, settings } = build(async ({ onEvent }) => {
      onEvent({ type: 'done' })
    })
    settings.get.mockReturnValue({ ...DEFAULT_SETTINGS, useDefaultSystemPrompt: false })

    await service.send(input)
    await vi.waitFor(() => expect(streamSSE).toHaveBeenCalled())

    const body = streamSSE.mock.calls[0]?.[1].body as { options: unknown }
    expect(body.options).toEqual({})
  })

  it('passes regenerate options through to the payload', async () => {
    const { service, messages, streamSSE } = build(async ({ onEvent }) => {
      onEvent({ type: 'done' })
    })
    messages.list.mockReturnValue([userMessage, assistantMessage])
    messages.history.mockReturnValue([userMessage, assistantMessage])
    messages.beginRegeneration.mockReturnValue({
      ...assistantMessage,
      content: '',
      status: 'streaming'
    })

    await service.regenerate({
      ...regenerateInput,
      options: { temperature: 0, maxTokens: 2048 }
    })
    await vi.waitFor(() => expect(streamSSE).toHaveBeenCalled())

    const body = streamSSE.mock.calls[0]?.[1].body as { options: unknown }
    expect(body.options).toMatchObject({ temperature: 0, maxTokens: 2048 })
  })
})
