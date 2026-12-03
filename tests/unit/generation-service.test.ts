import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { GenerationProgressPush } from '@shared/domain/generation'
import type { ApiProxy } from '../../src/main/services/api-proxy'
import { ApiError } from '../../src/main/services/api-proxy'
import { AttachmentRepository } from '../../src/main/repositories/attachment.repo'
import { ConversationRepository } from '../../src/main/repositories/conversation.repo'
import { MessageRepository } from '../../src/main/repositories/message.repo'
import { Database } from '../../src/main/storage/database'
import { ConversationActivity } from '../../src/main/services/conversation-activity'
import { GenerationService } from '../../src/main/services/generation.service'

const ATTACHMENT = {
  id: 'a'.repeat(32),
  name: 'generated-image.png',
  mime: 'image/png',
  size: 128,
  kind: 'image',
  createdAt: '2026-01-01T00:00:00.000Z'
}

function makeApi() {
  return { requestJson: vi.fn() }
}

interface Harness {
  database: Database
  conversations: ConversationRepository
  messages: MessageRepository
  activity: ConversationActivity
  api: ReturnType<typeof makeApi>
  pushes: GenerationProgressPush[]
  service: GenerationService
  conversationId: string
}

function harness(): Harness {
  const database = new Database(':memory:')
  const conversations = new ConversationRepository(database)
  const messages = new MessageRepository(database)
  const attachments = new AttachmentRepository(database)
  const activity = new ConversationActivity()
  const api = makeApi()
  const pushes: GenerationProgressPush[] = []
  const service = new GenerationService(
    conversations,
    messages,
    attachments,
    api as unknown as ApiProxy,
    activity,
    (push) => pushes.push(push)
  )
  const conversation = conversations.create({ providerId: 'openai', model: 'dall-e-3' })
  return {
    database,
    conversations,
    messages,
    activity,
    api,
    pushes,
    service,
    conversationId: conversation.id
  }
}

function startInput(conversationId: string, requestId = 'req-1') {
  return {
    requestId,
    conversationId,
    providerId: 'openai',
    model: 'dall-e-3',
    kind: 'image' as const,
    prompt: '一只戴帽子的猫',
    size: '1024x1024'
  }
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('GenerationService.start', () => {
  it('creates messages, submits a job and completes with an attachment', async () => {
    const h = harness()
    h.api.requestJson.mockImplementation(async (path: string) => {
      if (path === '/v1/generation/jobs') return { jobId: 'job-1' }
      return {
        id: 'job-1',
        status: 'succeeded',
        progress: 100,
        attachment: ATTACHMENT
      }
    })

    const result = await h.service.start(startInput(h.conversationId))

    const user = h.messages.get(result.userMessageId)!
    const assistant = h.messages.get(result.assistantMessageId)!
    expect(user.content).toBe('一只戴帽子的猫')
    expect(assistant.status).toBe('streaming')
    expect(assistant.generation).toMatchObject({ kind: 'image', model: 'dall-e-3' })
    expect(h.conversations.get(h.conversationId)?.title).toBe('一只戴帽子的猫')
    expect(h.activity.isBusy(h.conversationId)).toBe(true)
    expect(h.pushes[0]).toMatchObject({ status: 'queued', progress: 5 })

    await vi.advanceTimersByTimeAsync(1_500)

    const done = h.messages.get(result.assistantMessageId)!
    expect(done.status).toBe('complete')
    expect(done.attachments.map((item) => item.id)).toEqual([ATTACHMENT.id])
    expect(done.generation?.kind).toBe('image')
    expect(h.pushes.at(-1)).toMatchObject({ status: 'succeeded', progress: 100 })
    expect(h.activity.isBusy(h.conversationId)).toBe(false)
    h.database.close()
  })

  it('rejects a second job while the conversation is busy', async () => {
    const h = harness()
    h.api.requestJson.mockResolvedValue({ jobId: 'job-1' })
    await h.service.start(startInput(h.conversationId))

    await expect(h.service.start(startInput(h.conversationId, 'req-2'))).rejects.toThrow(
      '该会话正在生成内容'
    )
    expect(h.messages.list(h.conversationId)).toHaveLength(2)
    h.database.close()
  })

  it('marks the placeholder as failed when submission fails', async () => {
    const h = harness()
    h.api.requestJson.mockRejectedValue(new Error('本地服务不可用'))

    await expect(h.service.start(startInput(h.conversationId))).rejects.toThrow(
      '本地服务不可用'
    )

    const messages = h.messages.list(h.conversationId)
    expect(messages).toHaveLength(2)
    expect(messages[1]!.role).toBe('assistant')
    expect(messages[1]!.status).toBe('error')
    expect(messages[1]!.error?.code).toBe('generation_start_failed')
    expect(h.pushes.at(-1)).toMatchObject({ status: 'failed' })
    expect(h.activity.isBusy(h.conversationId)).toBe(false)
    h.database.close()
  })
})

describe('GenerationService polling', () => {
  it('broadcasts progress and maps a lost job to a retryable error', async () => {
    const h = harness()
    let polls = 0
    h.api.requestJson.mockImplementation(async (path: string) => {
      if (path === '/v1/generation/jobs') return { jobId: 'job-1' }
      polls += 1
      if (polls === 1) {
        return { id: 'job-1', status: 'running', progress: 40, message: '生成中' }
      }
      throw new ApiError('job_not_found', '任务不存在', 404)
    })

    const result = await h.service.start(startInput(h.conversationId))
    await vi.advanceTimersByTimeAsync(1_500)
    expect(h.pushes.at(-1)).toMatchObject({ status: 'running', progress: 40 })
    await vi.advanceTimersByTimeAsync(1_500)

    const message = h.messages.get(result.assistantMessageId)!
    expect(message.status).toBe('error')
    expect(message.error?.code).toBe('job_lost')
    expect(message.error?.retryable).toBe(true)
    expect(h.activity.isBusy(h.conversationId)).toBe(false)
    h.database.close()
  })
})

describe('GenerationService.cancel', () => {
  it('cancels remotely and finalizes the placeholder', async () => {
    const h = harness()
    h.api.requestJson.mockImplementation(async (path: string) => {
      if (path === '/v1/generation/jobs') return { jobId: 'job-1' }
      return { id: 'job-1', status: 'running', progress: 20 }
    })
    const result = await h.service.start(startInput(h.conversationId))

    await h.service.cancel('req-1')

    expect(h.api.requestJson).toHaveBeenCalledWith(
      '/v1/generation/jobs/job-1/cancel',
      expect.objectContaining({ method: 'POST' })
    )
    const message = h.messages.get(result.assistantMessageId)!
    expect(message.status).toBe('cancelled')
    expect(h.pushes.at(-1)).toMatchObject({ status: 'cancelled' })
    expect(h.activity.isBusy(h.conversationId)).toBe(false)

    // The in-flight poll must not resurrect or refinalize the cancelled row.
    await vi.advanceTimersByTimeAsync(5_000)
    expect(h.messages.get(result.assistantMessageId)?.status).toBe('cancelled')
    h.database.close()
  })

  it('ignores unknown request ids', async () => {
    const h = harness()
    await expect(h.service.cancel('missing')).resolves.toBeUndefined()
    h.database.close()
  })
})

describe('GenerationService.retry', () => {
  it('reuses the assistant row and the original parameters', async () => {
    const h = harness()
    h.api.requestJson.mockImplementation(async (path: string) => {
      if (path === '/v1/generation/jobs') return { jobId: 'job-2' }
      return { id: 'job-2', status: 'running', progress: 10 }
    })
    const failed = h.messages.create({
      conversationId: h.conversationId,
      role: 'assistant',
      status: 'error',
      generation: {
        kind: 'image',
        providerId: 'openai',
        model: 'dall-e-3',
        prompt: '原始提示词',
        size: '1024x1024'
      }
    })
    h.messages.finalize(failed.id, {
      status: 'error',
      error: { code: 'generation_failed', message: '失败' }
    })

    const result = await h.service.retry({
      requestId: 'req-retry',
      conversationId: h.conversationId,
      assistantMessageId: failed.id
    })

    expect(result.assistantMessageId).toBe(failed.id)
    const reset = h.messages.get(failed.id)!
    expect(reset.status).toBe('streaming')
    expect(reset.generation?.prompt).toBe('原始提示词')
    expect(h.api.requestJson).toHaveBeenCalledWith(
      '/v1/generation/jobs',
      expect.objectContaining({
        body: expect.objectContaining({
          prompt: '原始提示词',
          size: '1024x1024',
          kind: 'image'
        })
      })
    )
    expect(h.activity.isBusy(h.conversationId)).toBe(true)
    h.database.close()
  })

  it('rejects non-generation and streaming messages', async () => {
    const h = harness()
    const chat = h.messages.create({
      conversationId: h.conversationId,
      role: 'assistant',
      content: '普通回答'
    })

    await expect(
      h.service.retry({
        requestId: 'r',
        conversationId: h.conversationId,
        assistantMessageId: chat.id
      })
    ).rejects.toThrow('该消息不是生成结果')
    h.database.close()
  })
})
