import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Conversation } from '@shared/domain/conversation'
import type { GenerationProgressPush } from '@shared/domain/generation'
import type { Message } from '@shared/domain/message'
import type { ProviderInfo } from '@shared/domain/provider'
import { DEFAULT_SETTINGS } from '@shared/domain/settings'
import type { StreamPush } from '@shared/domain/stream'
import { LIMITS } from '@shared/constants/limits'
import type { WeiAgentApi } from '@shared/ipc/api'

const conversation: Conversation = {
  id: 'c1',
  title: '测试',
  providerId: 'p1',
  model: 'm1',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z'
}

const provider: ProviderInfo = {
  id: 'p1',
  label: 'Provider',
  adapter: 'openai',
  defaultBaseUrl: null,
  requiresKey: true,
  hasKey: true,
  models: [{ id: 'm1', capabilities: ['text'] }],
  lastValidatedAt: null
}

function message(id: string, status: Message['status'], error?: Message['error']): Message {
  return {
    id,
    conversationId: conversation.id,
    role: id === 'u1' ? 'user' : 'assistant',
    content: '',
    attachments: [],
    status,
    ...(error ? { error } : {}),
    createdAt: '2026-01-01T00:00:00.000Z'
  }
}

interface Harness {
  useChatStore: typeof import('@renderer/store/chat.store').useChatStore
  useAppStore: typeof import('@renderer/store/app.store').useAppStore
  api: {
    chat: {
      send: ReturnType<typeof vi.fn>
      regenerate: ReturnType<typeof vi.fn>
      cancel: ReturnType<typeof vi.fn>
      onStream: ReturnType<typeof vi.fn>
    }
    conversations: {
      list: ReturnType<typeof vi.fn>
      create: ReturnType<typeof vi.fn>
      messages: ReturnType<typeof vi.fn>
      remove: ReturnType<typeof vi.fn>
      setModel: ReturnType<typeof vi.fn>
      setSkills: ReturnType<typeof vi.fn>
    }
    messages: {
      setFeedback: ReturnType<typeof vi.fn>
    }
    attachments: {
      upload: ReturnType<typeof vi.fn>
    }
    generation: {
      start: ReturnType<typeof vi.fn>
      retry: ReturnType<typeof vi.fn>
      cancel: ReturnType<typeof vi.fn>
      onProgress: ReturnType<typeof vi.fn>
    }
    settings: {
      set: ReturnType<typeof vi.fn>
    }
  }
}

let pushListener: ((push: StreamPush) => void) | null = null
let generationListener: ((push: GenerationProgressPush) => void) | null = null

async function boot(): Promise<Harness> {
  vi.resetModules()
  pushListener = null
  generationListener = null

  let uploadCount = 0
  const api = {
    chat: {
      send: vi.fn(async () => ({ userMessageId: 'u1', assistantMessageId: 'a1' })),
      regenerate: vi.fn(async () => ({ assistantMessageId: 'a1' })),
      cancel: vi.fn(async () => undefined),
      onStream: vi.fn((cb: (push: StreamPush) => void) => {
        pushListener = cb
        return () => {
          pushListener = null
        }
      })
    },
    conversations: {
      list: vi.fn(async () => [conversation]),
      create: vi.fn(async (input: { providerId: string; model: string }) => ({
        ...conversation,
        id: 'c2',
        providerId: input.providerId,
        model: input.model
      })),
      messages: vi.fn(async (): Promise<Message[]> => []),
      remove: vi.fn(async () => undefined),
      setModel: vi.fn(async () => undefined),
      setSkills: vi.fn(async () => undefined)
    },
    messages: {
      setFeedback: vi.fn(async () => undefined)
    },
    attachments: {
      upload: vi.fn(
        async (input: {
          name: string
          mime: string
          data: ArrayBuffer | Uint8Array
        }) => ({
          id: `at${++uploadCount}`,
          name: input.name,
          mime: input.mime,
          size:
            input.data instanceof Uint8Array ? input.data.byteLength : input.data.byteLength,
          kind: input.mime.startsWith('video/') ? 'video' : 'image',
          createdAt: '2026-01-01T00:00:00.000Z'
        })
      )
    },
    generation: {
      start: vi.fn(async () => ({ userMessageId: 'u1', assistantMessageId: 'a1' })),
      retry: vi.fn(async () => ({ userMessageId: 'a1', assistantMessageId: 'a1' })),
      cancel: vi.fn(async () => undefined),
      onProgress: vi.fn((cb: (push: GenerationProgressPush) => void) => {
        generationListener = cb
        return () => {
          generationListener = null
        }
      })
    },
    settings: {
      set: vi.fn(async (patch: Record<string, unknown>) => ({ ...DEFAULT_SETTINGS, ...patch }))
    }
  }

  vi.stubGlobal('window', { api: api as unknown as WeiAgentApi })

  const chat = await import('@renderer/store/chat.store')
  const app = await import('@renderer/store/app.store')

  app.useAppStore.setState({
    providers: [provider],
    settings: { ...DEFAULT_SETTINGS, defaultProviderId: provider.id, defaultModel: 'm1' }
  })
  chat.useChatStore.setState({ conversations: [conversation], activeId: conversation.id })

  return { useChatStore: chat.useChatStore, useAppStore: app.useAppStore, api }
}

function seedStream(chat: Harness['useChatStore'], requestId = 'r1', assistantMessageId?: string): void {
  chat.setState({
    pending: true,
    stream: {
      requestId,
      conversationId: conversation.id,
      ...(assistantMessageId ? { assistantMessageId } : {}),
      content: '',
      reasoning: '',
      toolRuns: []
    }
  })
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('chat store stream subscription', () => {
  it('subscribes to chat:stream when the module loads (no initialize needed)', async () => {
    const { api } = await boot()

    expect(api.chat.onStream).toHaveBeenCalledTimes(1)
    expect(pushListener).toBeTypeOf('function')
  })

  it('applies deltas for the active request only', async () => {
    const { useChatStore } = await boot()
    seedStream(useChatStore)

    pushListener!({ requestId: 'r1', event: { type: 'text-delta', text: '你好' } })
    expect(useChatStore.getState().stream?.content).toBe('你好')

    pushListener!({ requestId: 'other', event: { type: 'text-delta', text: '!!' } })
    expect(useChatStore.getState().stream?.content).toBe('你好')
  })

  it('tracks image tool progress and attaches the generated image', async () => {
    const { useChatStore } = await boot()
    seedStream(useChatStore)

    pushListener!({
      requestId: 'r1',
      event: { type: 'tool-call', call: { id: 't1', name: 'generate_image', arguments: '{}' } }
    })
    pushListener!({
      requestId: 'r1',
      event: { type: 'generation-progress', callId: 't1', status: 'running', progress: 40 }
    })

    let run = useChatStore.getState().stream!.toolRuns[0]!
    expect(run.status).toBe('running')
    expect(run.progress).toBe(40)

    pushListener!({
      requestId: 'r1',
      event: {
        type: 'generation-result',
        callId: 't1',
        attachment: {
          id: 'a'.repeat(32),
          name: 'generated-image.png',
          mime: 'image/png',
          size: 128,
          kind: 'image',
          createdAt: '2026-01-01T00:00:00.000Z'
        }
      }
    })

    run = useChatStore.getState().stream!.toolRuns[0]!
    expect(run.status).toBe('succeeded')
    expect(run.progress).toBe(100)
    expect(run.attachment?.id).toBe('a'.repeat(32))
  })

  it('tracks image recognition status', async () => {
    const { useChatStore } = await boot()
    seedStream(useChatStore)

    pushListener!({
      requestId: 'r1',
      event: {
        type: 'vision-status',
        status: 'describing',
        completed: 1,
        total: 2,
        message: '识别第 2/2 张图片'
      }
    })

    expect(useChatStore.getState().stream?.vision).toEqual({
      status: 'describing',
      completed: 1,
      total: 2,
      message: '识别第 2/2 张图片'
    })
  })

  it('clears the stream and stops reconciling on done', async () => {
    const { useChatStore, api } = await boot()
    seedStream(useChatStore)

    pushListener!({ requestId: 'r1', event: { type: 'done' } })

    expect(useChatStore.getState().stream).toBeNull()
    expect(useChatStore.getState().pending).toBe(false)

    const calls = api.conversations.messages.mock.calls.length
    await vi.advanceTimersByTimeAsync(10_000)
    expect(api.conversations.messages.mock.calls.length).toBe(calls)
  })
})

describe('chat store reconciliation watchdog', () => {
  it('attaches the assistant message id after send resolves', async () => {
    const { useChatStore } = await boot()

    await useChatStore.getState().send('你好')

    expect(useChatStore.getState().stream?.assistantMessageId).toBe('a1')
  })

  it('ends the stream when a push was lost but the message is terminal', async () => {
    const { useChatStore, api } = await boot()
    const failure = { code: 'invalid_request', message: 'model missing', retryable: false }
    api.conversations.messages.mockResolvedValue([message('u1', 'complete'), message('a1', 'error', failure)])

    await useChatStore.getState().send('你好')
    await vi.advanceTimersByTimeAsync(4_000)

    const state = useChatStore.getState()
    expect(state.stream).toBeNull()
    expect(state.pending).toBe(false)
    expect(state.messages.map((item) => item.id)).toEqual(['u1', 'a1'])
    expect(api.conversations.list).toHaveBeenCalled()
  })

  it('keeps waiting while the assistant message is still streaming', async () => {
    const { useChatStore, api } = await boot()
    api.conversations.messages.mockResolvedValue([message('u1', 'complete'), message('a1', 'streaming')])

    await useChatStore.getState().send('你好')
    await vi.advanceTimersByTimeAsync(4_000)
    expect(useChatStore.getState().pending).toBe(true)
    expect(useChatStore.getState().stream).not.toBeNull()

    api.conversations.messages.mockResolvedValue([message('u1', 'complete'), message('a1', 'complete')])
    await vi.advanceTimersByTimeAsync(4_000)

    expect(useChatStore.getState().stream).toBeNull()
    expect(useChatStore.getState().pending).toBe(false)
  })

  it('clears pending after an error push when done never arrives', async () => {
    const { useChatStore, api } = await boot()
    api.conversations.messages.mockResolvedValue([
      message('u1', 'complete'),
      message('a1', 'error', { code: 'chat_failed', message: 'boom' })
    ])

    await useChatStore.getState().send('你好')
    const requestId = useChatStore.getState().stream!.requestId

    pushListener!({ requestId, event: { type: 'error', code: 'chat_failed', message: 'boom' } })
    expect(useChatStore.getState().stream?.error).toBe('boom')
    expect(useChatStore.getState().pending).toBe(true)

    await vi.advanceTimersByTimeAsync(4_000)

    expect(useChatStore.getState().stream).toBeNull()
    expect(useChatStore.getState().pending).toBe(false)
  })
})

function userTurn(content: string): Message {
  return { ...message('u1', 'complete'), content }
}

function failedTurn(): Message {
  return message('a1', 'error', {
    code: 'invalid_request',
    message: 'The supported API model names are deepseek-flash, deepseek-v4-pro',
    retryable: false
  })
}

describe('chat store model repair', () => {
  it('switches to the suggested model and replays the failed turn', async () => {
    const { useChatStore, api } = await boot()
    const failed = failedTurn()
    useChatStore.setState({ messages: [userTurn('你好'), failed], pending: false, stream: null })

    await useChatStore.getState().retryWithModel(failed, 'deepseek-flash')

    expect(api.conversations.setModel).toHaveBeenCalledWith({
      id: conversation.id,
      providerId: provider.id,
      model: 'deepseek-flash'
    })
    // 重试改为原地重新生成失败回复，不再新建一条用户消息。
    expect(api.chat.regenerate).toHaveBeenCalledWith(
      expect.objectContaining({ assistantMessageId: failed.id })
    )
    expect(api.chat.send).not.toHaveBeenCalled()
  })

  it('does not replay when the model switch fails', async () => {
    const { useChatStore, api } = await boot()
    const failed = failedTurn()
    useChatStore.setState({ messages: [userTurn('你好'), failed], pending: false, stream: null })
    api.conversations.setModel.mockRejectedValueOnce(new Error('ipc down'))

    await useChatStore.getState().retryWithModel(failed, 'deepseek-flash')

    expect(api.chat.send).not.toHaveBeenCalled()
  })

  it('ignores repair clicks while a stream is pending', async () => {
    const { useChatStore, api } = await boot()
    const failed = failedTurn()
    useChatStore.setState({ messages: [userTurn('你好'), failed], pending: true, stream: null })

    await useChatStore.getState().retryWithModel(failed, 'deepseek-flash')

    expect(api.conversations.setModel).not.toHaveBeenCalled()
    expect(api.chat.send).not.toHaveBeenCalled()
  })

  it('ignores a stale message from another conversation', async () => {
    const { useChatStore, api } = await boot()
    const other: Conversation = { ...conversation, id: 'c2' }
    const failed = { ...failedTurn(), conversationId: 'c2' }
    useChatStore.setState({
      conversations: [conversation, other],
      activeId: conversation.id,
      messages: [failed],
      pending: false,
      stream: null
    })

    await useChatStore.getState().retryWithModel(failed, 'deepseek-flash')

    expect(api.conversations.setModel).not.toHaveBeenCalled()
    expect(api.chat.send).not.toHaveBeenCalled()
  })
})

describe('chat store setModel', () => {
  it('reports IPC failures without mutating the conversation', async () => {
    const { useChatStore, api } = await boot()
    api.conversations.setModel.mockRejectedValueOnce(new Error('boom'))

    const ok = await useChatStore.getState().setModel(provider.id, 'm2')

    expect(ok).toBe(false)
    expect(useChatStore.getState().conversations[0]?.model).toBe('m1')
  })

  it('updates the named conversation and the saved default', async () => {
    const { useChatStore, useAppStore, api } = await boot()

    const ok = await useChatStore.getState().setModel(provider.id, '  m2  ', conversation.id)

    expect(ok).toBe(true)
    expect(api.conversations.setModel).toHaveBeenCalledWith({
      id: conversation.id,
      providerId: provider.id,
      model: 'm2'
    })
    expect(useChatStore.getState().conversations[0]?.model).toBe('m2')
    expect(useAppStore.getState().settings.defaultModel).toBe('m2')
    expect(api.settings.set).toHaveBeenCalledWith({
      defaultProviderId: provider.id,
      defaultModel: 'm2'
    })
  })

  it('updates the conversation before the IPC call resolves', async () => {
    const { useChatStore, api } = await boot()
    let finish!: () => void
    api.conversations.setModel.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = () => resolve(undefined)
      })
    )

    const running = useChatStore.getState().setModel(provider.id, 'm2')

    expect(useChatStore.getState().conversations[0]?.model).toBe('m2')
    finish()
    await running
    expect(useChatStore.getState().conversations[0]?.model).toBe('m2')
  })

  it('keeps a newer selection when an older write fails late', async () => {
    const { useChatStore, api } = await boot()
    let failFirst!: (error: Error) => void
    api.conversations.setModel.mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        failFirst = reject
      })
    )

    const first = useChatStore.getState().setModel(provider.id, 'm2')
    const second = useChatStore.getState().setModel(provider.id, 'm3')
    // 让排队中的第一次写入真正开始，再让它在第二次写入之后失败。
    await vi.advanceTimersByTimeAsync(0)
    failFirst(new Error('late failure'))
    await first
    await second

    expect(useChatStore.getState().conversations[0]?.model).toBe('m3')
  })
})

describe('chat store auto latest model', () => {
  const deepseekModels: ProviderInfo['models'] = [
    { id: 'deepseek-flash', label: 'DeepSeek-V4.1-Flash', capabilities: ['text', 'tools'] },
    { id: 'deepseek-v4-pro', label: 'DeepSeek-V4-Pro', capabilities: ['text', 'tools'] }
  ]

  it('keeps a saved pro model instead of downgrading to flash', async () => {
    const { useChatStore, useAppStore, api } = await boot()
    useAppStore.setState({
      providers: [{ ...provider, id: 'deepseek', label: 'DeepSeek', models: deepseekModels }],
      settings: {
        ...DEFAULT_SETTINGS,
        defaultProviderId: 'deepseek',
        defaultModel: 'deepseek-v4-pro',
        autoLatestModel: true
      }
    })

    const created = await useChatStore.getState().createConversation()

    expect(created?.model).toBe('deepseek-v4-pro')
    expect(api.conversations.create).toHaveBeenCalledWith({
      providerId: 'deepseek',
      model: 'deepseek-v4-pro'
    })
    expect(useAppStore.getState().settings.defaultModel).toBe('deepseek-v4-pro')
  })

  it('keeps the saved model when auto-latest is disabled', async () => {
    const { useChatStore, useAppStore } = await boot()
    useAppStore.setState({
      providers: [{ ...provider, id: 'deepseek', label: 'DeepSeek', models: deepseekModels }],
      settings: {
        ...DEFAULT_SETTINGS,
        defaultProviderId: 'deepseek',
        defaultModel: 'deepseek-v4-pro',
        autoLatestModel: false
      }
    })

    const created = await useChatStore.getState().createConversation()

    expect(created?.model).toBe('deepseek-v4-pro')
  })
})

describe('chat store model switch races', () => {
  it('waits for an in-flight model switch before sending', async () => {
    const { useChatStore, api } = await boot()
    let finish!: () => void
    api.conversations.setModel.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = () => resolve(undefined)
      })
    )

    const switching = useChatStore.getState().setModel(provider.id, 'm2')
    const sending = useChatStore.getState().send('你好')
    await vi.advanceTimersByTimeAsync(0)

    expect(api.chat.send).not.toHaveBeenCalled()

    finish()
    await switching
    await sending

    expect(api.chat.send).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: provider.id, model: 'm2' })
    )
  })

  it('aborts the send when the pending model switch fails', async () => {
    const { useChatStore, api } = await boot()
    let fail!: (error: Error) => void
    api.conversations.setModel.mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        fail = reject
      })
    )

    const switching = useChatStore.getState().setModel(provider.id, 'm2')
    const sending = useChatStore.getState().send('你好')
    fail(new Error('ipc down'))
    await switching
    await sending

    expect(api.chat.send).not.toHaveBeenCalled()
    expect(useChatStore.getState().conversations[0]?.model).toBe('m1')
  })

  it('sends only once while waiting for the model write', async () => {
    const { useChatStore, api } = await boot()
    let finish!: () => void
    api.conversations.setModel.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = () => resolve(undefined)
      })
    )

    const switching = useChatStore.getState().setModel(provider.id, 'm2')
    const first = useChatStore.getState().send('你好')
    const second = useChatStore.getState().send('你好')

    finish()
    await switching
    await Promise.all([first, second])

    expect(api.chat.send).toHaveBeenCalledTimes(1)
  })

  it('waits for an in-flight model switch before regenerating', async () => {
    const { useChatStore, api } = await boot()
    const user = userTurn('你好')
    const assistant = assistantTurn('旧回复')
    useChatStore.setState({ messages: [user, assistant], pending: false, stream: null })
    let finish!: () => void
    api.conversations.setModel.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = () => resolve(undefined)
      })
    )

    const switching = useChatStore.getState().setModel(provider.id, 'm2')
    const running = useChatStore.getState().regenerate(assistant)
    await vi.advanceTimersByTimeAsync(0)

    expect(api.chat.regenerate).not.toHaveBeenCalled()

    finish()
    await switching
    await running

    expect(api.chat.regenerate).toHaveBeenCalledWith(
      expect.objectContaining({ assistantMessageId: assistant.id })
    )
  })

  it('waits for an in-flight model switch before starting generation', async () => {
    const { useChatStore, api } = await boot()
    useChatStore.setState({ composerMode: 'image' })
    let finish!: () => void
    api.conversations.setModel.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = () => resolve(undefined)
      })
    )

    const switching = useChatStore.getState().setModel(provider.id, 'm2')
    const running = useChatStore.getState().startGeneration('一只猫', { size: '1024x1024' })
    await vi.advanceTimersByTimeAsync(0)

    expect(api.generation.start).not.toHaveBeenCalled()

    finish()
    await switching
    await running

    expect(api.generation.start).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: provider.id, model: 'm2' })
    )
  })
})

function assistantTurn(content = '回答', id = 'a1'): Message {
  return { ...message(id, 'complete'), role: 'assistant', content }
}

describe('chat store retry', () => {
  it('regenerates the failed reply in place without duplicating the user turn', async () => {
    const { useChatStore, api } = await boot()
    const user = userTurn('你好')
    const failed: Message = { ...message('a1', 'error'), role: 'assistant' }
    useChatStore.setState({ messages: [user, failed], pending: false, stream: null })

    await useChatStore.getState().retry(failed)

    expect(api.chat.send).not.toHaveBeenCalled()
    expect(api.chat.regenerate).toHaveBeenCalledWith(
      expect.objectContaining({ assistantMessageId: failed.id })
    )
  })

  it('refuses to retry a failed reply that is not the last message', async () => {
    const { useChatStore, api } = await boot()
    const user = userTurn('你好')
    const failed: Message = { ...message('a1', 'error'), role: 'assistant' }
    const later = assistantTurn('后续回复', 'a2')
    useChatStore.setState({
      messages: [user, failed, later],
      pending: false,
      stream: null
    })

    await useChatStore.getState().retry(failed)

    expect(api.chat.regenerate).not.toHaveBeenCalled()
    expect(api.chat.send).not.toHaveBeenCalled()
  })
})

describe('chat store regenerate', () => {
  it('optimistically clears the last answer and re-arms the same message id', async () => {
    const { useChatStore, api } = await boot()
    const user = userTurn('你好')
    const assistant = assistantTurn('旧回复')
    useChatStore.setState({ messages: [user, assistant], pending: false, stream: null })
    api.conversations.messages.mockResolvedValue([
      user,
      { ...assistant, content: '', status: 'streaming' }
    ])

    // 让 regenerate 的 IPC 挂起，以便观察乐观清空发生在请求返回之前。
    let finish!: (result: { assistantMessageId: string }) => void
    api.chat.regenerate.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve
      })
    )

    const running = useChatStore.getState().regenerate(assistant)
    // regenerate 现在会先等待模型落库（即使没有写入也会让出一个微任务）。
    await vi.advanceTimersByTimeAsync(0)

    expect(useChatStore.getState().pending).toBe(true)
    expect(useChatStore.getState().messages.map((item) => item.id)).toEqual(['u1'])
    expect(api.chat.regenerate).toHaveBeenCalledWith({
      requestId: expect.any(String),
      conversationId: conversation.id,
      assistantMessageId: assistant.id
    })

    finish({ assistantMessageId: assistant.id })
    await running

    expect(useChatStore.getState().stream?.assistantMessageId).toBe(assistant.id)
    expect(useChatStore.getState().stream?.conversationId).toBe(conversation.id)
  })

  it('restores the old reply when the regenerate IPC call fails', async () => {
    const { useChatStore, useAppStore, api } = await boot()
    const user = userTurn('你好')
    const assistant = assistantTurn('旧回复')
    useChatStore.setState({ messages: [user, assistant], pending: false, stream: null })
    api.chat.regenerate.mockRejectedValueOnce(new Error('sidecar down'))
    api.conversations.messages.mockResolvedValue([user, assistant])

    await useChatStore.getState().regenerate(assistant)

    const state = useChatStore.getState()
    expect(state.messages.map((item) => item.id)).toEqual(['u1', 'a1'])
    expect(state.pending).toBe(false)
    expect(state.stream).toBeNull()
    expect(useAppStore.getState().toast?.message).toContain('sidecar down')
  })

  it('refuses to regenerate anything but the final assistant reply', async () => {
    const { useChatStore, api } = await boot()
    const user = userTurn('你好')
    const assistant = assistantTurn('旧回复')
    const followUp = userTurn('继续')
    useChatStore.setState({
      messages: [user, assistant, followUp],
      pending: false,
      stream: null
    })

    await useChatStore.getState().regenerate(assistant)

    expect(api.chat.regenerate).not.toHaveBeenCalled()
    expect(useChatStore.getState().messages).toHaveLength(3)
  })
})

describe('chat store composer options', () => {
  it('stores overrides in memory and removes a field when cleared', async () => {
    const { useChatStore } = await boot()

    useChatStore.getState().setComposerOptions({ temperature: 0.3, maxTokens: 8192 })
    expect(useChatStore.getState().composerOptions).toEqual({
      temperature: 0.3,
      maxTokens: 8192
    })

    useChatStore.getState().setComposerOptions({ temperature: undefined })
    expect(useChatStore.getState().composerOptions).toEqual({ maxTokens: 8192 })
  })

  it('omits options from a send when nothing was overridden', async () => {
    const { useChatStore, api } = await boot()

    await useChatStore.getState().send('你好')

    const payload = api.chat.send.mock.calls[0]?.[0] as { options?: unknown }
    expect(payload.options).toBeUndefined()
  })

  it('attaches overrides to the next message only', async () => {
    const { useChatStore, api } = await boot()
    useChatStore.getState().setComposerOptions({ temperature: 0, reasoningEffort: 'high' })

    await useChatStore.getState().send('你好')

    expect(api.chat.send).toHaveBeenCalledWith(
      expect.objectContaining({
        options: { temperature: 0, reasoningEffort: 'high' }
      })
    )
    // 发送不清空输入区选项：同一会话继续追问时沿用同一组参数。
    expect(useChatStore.getState().composerOptions).toEqual({
      temperature: 0,
      reasoningEffort: 'high'
    })
  })

  it('passes overrides to regenerate', async () => {
    const { useChatStore, api } = await boot()
    const user = userTurn('你好')
    const assistant = assistantTurn('旧回复')
    useChatStore.setState({
      messages: [user, assistant],
      pending: false,
      stream: null,
      composerOptions: { maxTokens: 2048 }
    })

    await useChatStore.getState().regenerate(assistant)

    expect(api.chat.regenerate).toHaveBeenCalledWith(
      expect.objectContaining({ options: { maxTokens: 2048 } })
    )
  })
})

describe('chat store feedback', () => {
  it('toggles like on and off and persists each state', async () => {
    const { useChatStore, api } = await boot()
    const assistant = assistantTurn('回答')
    useChatStore.setState({ messages: [assistant], pending: false, stream: null })

    await useChatStore.getState().setFeedback(assistant, 'like')

    expect(useChatStore.getState().messages[0]?.feedback).toBe('like')
    expect(api.messages.setFeedback).toHaveBeenLastCalledWith({
      messageId: assistant.id,
      feedback: 'like'
    })

    await useChatStore.getState().setFeedback(useChatStore.getState().messages[0]!, 'like')

    expect(useChatStore.getState().messages[0]?.feedback).toBeUndefined()
    expect(api.messages.setFeedback).toHaveBeenLastCalledWith({
      messageId: assistant.id,
      feedback: null
    })
  })

  it('switches mutually exclusive feedback', async () => {
    const { useChatStore } = await boot()
    const assistant = assistantTurn('回答')
    useChatStore.setState({ messages: [assistant], pending: false, stream: null })

    await useChatStore.getState().setFeedback(assistant, 'like')
    await useChatStore.getState().setFeedback(useChatStore.getState().messages[0]!, 'dislike')

    expect(useChatStore.getState().messages[0]?.feedback).toBe('dislike')
  })

  it('rolls back the optimistic value when persistence fails', async () => {
    const { useChatStore, useAppStore, api } = await boot()
    const assistant = assistantTurn('回答')
    useChatStore.setState({ messages: [assistant], pending: false, stream: null })
    api.messages.setFeedback.mockRejectedValueOnce(new Error('database locked'))

    await useChatStore.getState().setFeedback(assistant, 'like')

    expect(useChatStore.getState().messages[0]?.feedback).toBeUndefined()
    expect(useAppStore.getState().toast?.message).toContain('database locked')
  })

  it('does not let an older failed write undo a newer selection', async () => {
    const { useChatStore, api } = await boot()
    const assistant = assistantTurn('回答')
    useChatStore.setState({ messages: [assistant], pending: false, stream: null })

    let rejectFirst: ((error: Error) => void) | null = null
    api.messages.setFeedback.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectFirst = reject
        })
    )
    const first = useChatStore.getState().setFeedback(assistant, 'like')
    api.messages.setFeedback.mockResolvedValueOnce(undefined)
    await useChatStore.getState().setFeedback(
      useChatStore.getState().messages[0]!,
      'dislike'
    )

    rejectFirst!(new Error('late failure'))
    await first

    expect(useChatStore.getState().messages[0]?.feedback).toBe('dislike')
  })

  it('ignores user messages', async () => {
    const { useChatStore, api } = await boot()
    const user = userTurn('你好')
    useChatStore.setState({ messages: [user], pending: false, stream: null })

    await useChatStore.getState().setFeedback(user, 'like')

    expect(api.messages.setFeedback).not.toHaveBeenCalled()
  })
})

function generatedTurn(): Message {
  return {
    ...message('a1', 'error'),
    role: 'assistant',
    generation: {
      kind: 'image',
      providerId: provider.id,
      model: 'm1',
      prompt: '一只猫',
      size: '1024x1024'
    }
  }
}

describe('chat store generation', () => {
  it('submits an image job with the selected parameters', async () => {
    const { useChatStore, useAppStore, api } = await boot()
    useChatStore.setState({ composerMode: 'image', draft: '一只猫', pending: false })

    await useChatStore.getState().startGeneration('一只猫', { size: '1024x1024' })

    expect(api.generation.start).toHaveBeenCalledWith({
      requestId: expect.any(String),
      conversationId: conversation.id,
      providerId: provider.id,
      model: conversation.model,
      kind: 'image',
      prompt: '一只猫',
      size: '1024x1024'
    })
    const state = useChatStore.getState()
    expect(state.draft).toBe('')
    expect(state.pending).toBe(true)
    expect(state.generation).toMatchObject({
      conversationId: conversation.id,
      assistantMessageId: 'a1',
      kind: 'image',
      status: 'queued',
      progress: 5
    })
    expect(useAppStore.getState().toast).toBeNull()
  })

  it('includes video size and duration only for video jobs', async () => {
    const { useChatStore, api } = await boot()
    useChatStore.setState({ composerMode: 'video', pending: false })

    await useChatStore.getState().startGeneration('海浪', {
      size: '1280x720',
      durationSeconds: 8
    })

    expect(api.generation.start).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'video',
        size: '1280x720',
        durationSeconds: 8
      })
    )
  })

  it('ignores sends in chat mode and empty prompts', async () => {
    const { useChatStore, api } = await boot()
    useChatStore.setState({ composerMode: 'chat' })

    await useChatStore.getState().startGeneration('你好')
    useChatStore.setState({ composerMode: 'image' })
    await useChatStore.getState().startGeneration('   ')

    expect(api.generation.start).not.toHaveBeenCalled()
  })

  it('rolls back and reports a failed submission', async () => {
    const { useChatStore, useAppStore, api } = await boot()
    useChatStore.setState({ composerMode: 'image', pending: false })
    api.generation.start.mockRejectedValueOnce(new Error('sidecar down'))

    await useChatStore.getState().startGeneration('一只猫')

    expect(useChatStore.getState().generation).toBeNull()
    expect(useChatStore.getState().pending).toBe(false)
    expect(useAppStore.getState().toast?.message).toContain('sidecar down')
  })

  it('applies progress pushes for the active request only', async () => {
    const { useChatStore } = await boot()
    useChatStore.setState({ composerMode: 'image', pending: false })
    await useChatStore.getState().startGeneration('一只猫')
    const requestId = useChatStore.getState().generation!.requestId

    generationListener!({
      requestId: 'other',
      conversationId: conversation.id,
      assistantMessageId: 'a1',
      status: 'running',
      progress: 80
    })
    expect(useChatStore.getState().generation?.progress).toBe(5)

    generationListener!({
      requestId,
      conversationId: conversation.id,
      assistantMessageId: 'a1',
      status: 'running',
      progress: 40,
      message: '生成中'
    })
    expect(useChatStore.getState().generation).toMatchObject({
      status: 'running',
      progress: 40,
      message: '生成中'
    })
  })

  it('clears state and reloads messages on a terminal push', async () => {
    const { useChatStore, api } = await boot()
    useChatStore.setState({ composerMode: 'image', pending: false })
    await useChatStore.getState().startGeneration('一只猫')
    const requestId = useChatStore.getState().generation!.requestId
    api.conversations.messages.mockResolvedValue([
      generatedTurn(),
      {
        ...message('a2', 'complete'),
        role: 'assistant',
        attachments: [
          {
            id: 'b'.repeat(32),
            name: 'generated.png',
            mime: 'image/png',
            size: 10,
            kind: 'image',
            createdAt: '2026-01-01T00:00:00.000Z'
          }
        ],
        generation: { kind: 'image', providerId: 'p1', model: 'm1', prompt: '一只猫' }
      }
    ])

    generationListener!({
      requestId,
      conversationId: conversation.id,
      assistantMessageId: 'a2',
      status: 'succeeded',
      progress: 100
    })

    const state = useChatStore.getState()
    expect(state.generation).toBeNull()
    expect(state.pending).toBe(false)
    await vi.waitFor(() => {
      expect(useChatStore.getState().messages.some((item) => item.id === 'a2')).toBe(true)
    })
    expect(api.conversations.list).toHaveBeenCalled()
  })

  it('cancels the active generation', async () => {
    const { useChatStore, api } = await boot()
    useChatStore.setState({ composerMode: 'image', pending: false })
    await useChatStore.getState().startGeneration('一只猫')
    const requestId = useChatStore.getState().generation!.requestId

    await useChatStore.getState().cancelGeneration()

    expect(api.generation.cancel).toHaveBeenCalledWith(requestId)
  })

  it('retries a failed generation with the stored prompt', async () => {
    const { useChatStore, api } = await boot()
    const failed = generatedTurn()
    useChatStore.setState({ messages: [failed], pending: false, generation: null })

    await useChatStore.getState().retryGeneration(failed)

    expect(api.generation.retry).toHaveBeenCalledWith({
      requestId: expect.any(String),
      conversationId: conversation.id,
      assistantMessageId: failed.id
    })
    expect(useChatStore.getState().generation).toMatchObject({
      assistantMessageId: failed.id,
      kind: 'image'
    })
  })

  it('does not retry ordinary chat replies as generation', async () => {
    const { useChatStore, api } = await boot()
    const reply = assistantTurn('普通回答')
    useChatStore.setState({ messages: [reply], pending: false })

    await useChatStore.getState().retryGeneration(reply)

    expect(api.generation.retry).not.toHaveBeenCalled()
  })
})

const stagedImage = {
  id: 'at1',
  name: 'Screenshot.png',
  mime: 'image/png',
  size: 3,
  kind: 'image' as const,
  createdAt: '2026-01-01T00:00:00.000Z'
}

describe('chat store paste attachments', () => {
  function imageFile(name = 'Screenshot.png'): File {
    return new File([new Uint8Array([1, 2, 3])], name, { type: 'image/png' })
  }

  it('uploads pasted images sequentially and appends them to the tray', async () => {
    const { useChatStore, api } = await boot()

    await useChatStore.getState().pasteAttachments([
      imageFile('one.png'),
      imageFile('two.png')
    ])

    expect(api.attachments.upload).toHaveBeenCalledTimes(2)
    expect(api.attachments.upload.mock.calls.map((call) => call[0].name)).toEqual([
      'one.png',
      'two.png'
    ])
    expect(api.attachments.upload.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        conversationId: conversation.id,
        mime: 'image/png',
        data: expect.any(ArrayBuffer)
      })
    )
    expect(useChatStore.getState().tray.map((item) => item.name)).toEqual([
      'one.png',
      'two.png'
    ])
    expect(useChatStore.getState().picking).toBe(false)
  })

  it('ignores non-media files instead of uploading them', async () => {
    const { useChatStore, useAppStore, api } = await boot()
    const document = new File(['hello'], 'notes.txt', { type: 'text/plain' })

    await useChatStore.getState().pasteAttachments([document])

    expect(api.attachments.upload).not.toHaveBeenCalled()
    expect(useChatStore.getState().tray).toHaveLength(0)
    expect(useAppStore.getState().toast?.message).toContain('不是图片或视频')
  })

  it('uploads media even when the current model lacks the capability', async () => {
    // Uploading is always allowed; incompatibility is reported before sending.
    const { useChatStore, api } = await boot()

    await useChatStore.getState().pasteAttachments([imageFile()])

    expect(api.attachments.upload).toHaveBeenCalledTimes(1)
    expect(useChatStore.getState().tray).toHaveLength(1)
  })

  it('refuses files over the image limit before reading them', async () => {
    const { useChatStore, useAppStore, api } = await boot()
    const huge = imageFile('huge.png')
    Object.defineProperty(huge, 'size', { value: LIMITS.maxImageBytes + 1 })

    await useChatStore.getState().pasteAttachments([huge])

    expect(api.attachments.upload).not.toHaveBeenCalled()
    expect(useAppStore.getState().toast?.message).toContain('超过')
  })

  it('stops at the per-message attachment cap', async () => {
    const { useChatStore, useAppStore, api } = await boot()
    useChatStore.setState({
      tray: Array.from({ length: LIMITS.maxAttachmentsPerMessage }, (_, index) => ({
        id: `existing-${index}`,
        name: `existing-${index}.png`,
        mime: 'image/png',
        size: 1,
        kind: 'image' as const,
        createdAt: '2026-01-01T00:00:00.000Z'
      }))
    })

    await useChatStore.getState().pasteAttachments([imageFile()])

    expect(api.attachments.upload).not.toHaveBeenCalled()
    expect(useAppStore.getState().toast?.message).toContain('最多')
  })

  it('keeps uploading after one file fails and reports the failure', async () => {
    const { useChatStore, useAppStore, api } = await boot()
    api.attachments.upload
      .mockRejectedValueOnce(new Error('sidecar down'))
      .mockResolvedValueOnce({
        id: 'at2',
        name: 'two.png',
        mime: 'image/png',
        size: 3,
        kind: 'image',
        createdAt: '2026-01-01T00:00:00.000Z'
      })

    await useChatStore.getState().pasteAttachments([
      imageFile('one.png'),
      imageFile('two.png')
    ])

    expect(api.attachments.upload).toHaveBeenCalledTimes(2)
    expect(useChatStore.getState().tray.map((item) => item.name)).toEqual(['two.png'])
    expect(useAppStore.getState().toast?.kind).toBe('error')
    expect(useAppStore.getState().toast?.message).toContain('sidecar down')
  })
})

describe('chat store attachment capability guard', () => {
  it('blocks sending staged media to an explicitly text-only model', async () => {
    const { useChatStore, useAppStore, api } = await boot()
    useAppStore.setState({
      providers: [
        { ...provider, models: [{ id: 'm1', capabilities: ['text', 'text-only'] }] }
      ]
    })
    useChatStore.setState({ tray: [stagedImage] })

    await useChatStore.getState().send('看图')

    expect(api.chat.send).not.toHaveBeenCalled()
    expect(useChatStore.getState().pending).toBe(false)
    expect(useChatStore.getState().tray).toHaveLength(1)
    expect(useAppStore.getState().toast?.message).toContain('不支持图片')
  })

  it('sends staged media when the modality is unidentified', async () => {
    // Default provider tags the model as `text` only: no modality is known,
    // so the attachment must be sent and judged by the provider.
    const { useChatStore, api } = await boot()
    useChatStore.setState({ tray: [stagedImage] })

    await useChatStore.getState().send('看图')

    expect(api.chat.send).toHaveBeenCalledWith(
      expect.objectContaining({ attachmentIds: [stagedImage.id] })
    )
    expect(useChatStore.getState().tray).toHaveLength(0)
  })

  it('sends staged media once the model advertises vision', async () => {
    const { useChatStore, useAppStore, api } = await boot()
    useAppStore.setState({
      providers: [
        { ...provider, models: [{ id: 'm1', capabilities: ['text', 'vision'] }] }
      ]
    })
    useChatStore.setState({ tray: [stagedImage] })

    await useChatStore.getState().send('看图')

    expect(api.chat.send).toHaveBeenCalledWith(
      expect.objectContaining({ attachmentIds: [stagedImage.id] })
    )
    expect(useChatStore.getState().tray).toHaveLength(0)
  })

  it('refuses to retry a turn whose attachments the model cannot read', async () => {
    const { useChatStore, useAppStore, api } = await boot()
    useAppStore.setState({
      providers: [
        { ...provider, models: [{ id: 'm1', capabilities: ['text', 'text-only'] }] }
      ]
    })
    const user: Message = {
      ...message('u1', 'complete'),
      content: '看图',
      attachments: [stagedImage]
    }
    const failed: Message = { ...message('a1', 'error'), role: 'assistant' }
    useChatStore.setState({ messages: [user, failed], pending: false, stream: null })

    await useChatStore.getState().retry(failed)

    expect(api.chat.send).not.toHaveBeenCalled()
    expect(useAppStore.getState().toast?.message).toContain('不支持图片')
  })
})

describe('chat store composer mode', () => {
  it('returns to chat and clears staged attachments when switching conversations', async () => {
    const { useChatStore } = await boot()
    const other: Conversation = { ...conversation, id: 'c2', title: '另一个' }
    useChatStore.setState({
      conversations: [conversation, other],
      activeId: conversation.id,
      composerMode: 'video',
      tray: [stagedImage]
    })

    await useChatStore.getState().selectConversation(other.id)

    expect(useChatStore.getState().composerMode).toBe('chat')
    expect(useChatStore.getState().tray).toEqual([])
  })
})

describe('chat store skills', () => {
  it('persists the conversation skill selection optimistically', async () => {
    const { useChatStore, api } = await boot()

    await useChatStore
      .getState()
      .setConversationSkills(conversation.id, ['s1', 's2'])
    expect(useChatStore.getState().conversations[0]?.skillIds).toEqual(['s1', 's2'])
    expect(api.conversations.setSkills).toHaveBeenCalledWith({
      conversationId: conversation.id,
      skillIds: ['s1', 's2']
    })

    await useChatStore.getState().setConversationSkills(conversation.id, null)
    expect(useChatStore.getState().conversations[0]?.skillIds).toBeNull()
  })
})
