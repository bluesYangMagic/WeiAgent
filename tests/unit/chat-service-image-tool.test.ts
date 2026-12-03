import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS } from '@shared/domain/settings'
import type { StreamPush, UnifiedStreamEvent } from '@shared/domain/stream'
import type { ApiProxy } from '../../src/main/services/api-proxy'
import { AttachmentRepository } from '../../src/main/repositories/attachment.repo'
import { ConversationRepository } from '../../src/main/repositories/conversation.repo'
import { MessageRepository } from '../../src/main/repositories/message.repo'
import { SettingsRepository } from '../../src/main/repositories/settings.repo'
import { Database } from '../../src/main/storage/database'
import { ChatService } from '../../src/main/services/chat.service'
import { ConversationActivity } from '../../src/main/services/conversation-activity'

const ATTACHMENT = {
  id: 'a'.repeat(32),
  name: 'generated-image.png',
  mime: 'image/png',
  size: 128,
  kind: 'image' as const,
  createdAt: '2026-01-01T00:00:00.000Z'
}

function makeApi(events: UnifiedStreamEvent[]) {
  return {
    streamSSE: vi.fn(
      async (
        _path: string,
        options: { onEvent: (event: UnifiedStreamEvent) => void } & Record<string, unknown>
      ): Promise<void> => {
        for (const event of events) options.onEvent(event)
      }
    )
  }
}

function harness(events: UnifiedStreamEvent[], settingsPatch: Record<string, unknown> = {}) {
  const database = new Database(':memory:')
  const conversations = new ConversationRepository(database)
  const messages = new MessageRepository(database)
  const attachments = new AttachmentRepository(database)
  const settings = new SettingsRepository(database)
  settings.set({ ...DEFAULT_SETTINGS, ...settingsPatch } as never)

  const api = makeApi(events)
  const pushes: StreamPush[] = []
  const activity = new ConversationActivity()
  const service = new ChatService(
    conversations,
    messages,
    attachments,
    settings,
    api as unknown as ApiProxy,
    (push) => pushes.push(push),
    activity
  )
  const conversation = conversations.create({ providerId: 'deepseek', model: 'deepseek-chat' })
  return { conversations, messages, attachments, settings, api, pushes, service, conversation }
}

function sendInput(conversationId: string) {
  return {
    requestId: 'req-1',
    conversationId,
    providerId: 'deepseek',
    model: 'deepseek-chat',
    content: '画一只猫',
    attachmentIds: []
  }
}

/** 等主进程把异步流跑完并写入终态。 */
async function waitForTerminal(
  messages: MessageRepository,
  messageId: string
): Promise<void> {
  await vi.waitFor(() => {
    expect(messages.get(messageId)?.status).not.toBe('streaming')
  })
}

describe('ChatService image tool', () => {
  it('forwards imageTool only when both settings are set', async () => {
    const configured = harness([{ type: 'done' }], {
      imageToolProviderId: 'openai',
      imageToolModel: 'gpt-image-1'
    })
    await configured.service.send(sendInput(configured.conversation.id))

    const body = configured.api.streamSSE.mock.calls[0]![1].body as Record<string, unknown>
    expect(body.imageTool).toEqual({ providerId: 'openai', model: 'gpt-image-1' })

    const plain = harness([{ type: 'done' }])
    await plain.service.send(sendInput(plain.conversation.id))
    const plainBody = plain.api.streamSSE.mock.calls[0]![1].body as Record<string, unknown>
    expect(plainBody).not.toHaveProperty('imageTool')
  })

  it('forwards visionTool and relays vision status', async () => {
    const h = harness(
      [
        { type: 'vision-status', status: 'describing', completed: 0, total: 1 },
        { type: 'vision-status', status: 'done', completed: 1, total: 1 },
        { type: 'done' }
      ],
      { visionToolProviderId: 'openai', visionToolModel: 'gpt-4o' }
    )
    await h.service.send(sendInput(h.conversation.id))

    const body = h.api.streamSSE.mock.calls[0]![1].body as Record<string, unknown>
    expect(body.visionTool).toEqual({ providerId: 'openai', model: 'gpt-4o' })
    expect(h.pushes.map((push) => push.event.type)).toContain('vision-status')

    const plain = harness([{ type: 'done' }])
    await plain.service.send(sendInput(plain.conversation.id))
    const plainBody = plain.api.streamSSE.mock.calls[0]![1].body as Record<string, unknown>
    expect(plainBody).not.toHaveProperty('visionTool')
  })

  it('persists a generated attachment on the assistant message', async () => {
    const h = harness([
      { type: 'tool-call', call: { id: 't1', name: 'generate_image', arguments: '{}' } },
      { type: 'generation-progress', callId: 't1', status: 'running', progress: 40 },
      { type: 'generation-result', callId: 't1', attachment: ATTACHMENT },
      { type: 'text-delta', text: '画好了' },
      { type: 'done' }
    ])

    const result = await h.service.send(sendInput(h.conversation.id))
    await waitForTerminal(h.messages, result.assistantMessageId)

    const assistant = h.messages.get(result.assistantMessageId)!
    expect(assistant.status).toBe('complete')
    expect(assistant.content).toBe('画好了')
    expect(assistant.attachments.map((item) => item.id)).toEqual([ATTACHMENT.id])

    // 结果事件也被透传给了渲染进程
    const forwarded = h.pushes.map((push) => push.event.type)
    expect(forwarded).toContain('generation-progress')
    expect(forwarded).toContain('generation-result')
  })

  it('keeps the generated attachment when the final model round errors', async () => {
    const h = harness([
      { type: 'generation-result', callId: 't1', attachment: ATTACHMENT },
      { type: 'error', code: 'provider_error', message: '最后一轮失败', retryable: true },
      { type: 'done' }
    ])

    const result = await h.service.send(sendInput(h.conversation.id))
    await waitForTerminal(h.messages, result.assistantMessageId)

    const assistant = h.messages.get(result.assistantMessageId)!
    expect(assistant.status).toBe('error')
    expect(assistant.error?.message).toBe('最后一轮失败')
    expect(assistant.attachments.map((item) => item.id)).toEqual([ATTACHMENT.id])
  })
})
