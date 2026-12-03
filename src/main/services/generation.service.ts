/**
 * 图片/视频生成服务。
 *
 * 侧车负责与供应商交互（多数视频模型是异步任务），主进程提交任务后按固定
 * 间隔轮询进度，并维护助手消息状态：排队 → 运行 → 成功/失败/取消。
 * 成功后把产物元数据落库，附件卡片由渲染进程通过 `weiagent-media://` 读取。
 */
import type { AttachmentMeta, AttachmentKind } from '@shared/domain/attachment'
import type {
  GenerationKind,
  GenerationProgressPush,
  GenerationRetryRequest,
  GenerationStartResult,
  GenerationStatus,
  MessageGeneration
} from '@shared/domain/generation'
import type { MessageError } from '@shared/domain/message'
import type { GenerationRetryInput, GenerationStartInput } from '@shared/ipc/contracts'
import type { AttachmentRepository } from '../repositories/attachment.repo'
import type { ConversationRepository } from '../repositories/conversation.repo'
import type { MessageRepository } from '../repositories/message.repo'
import type { ApiProxy } from './api-proxy'
import { ApiError } from './api-proxy'
import type { ConversationActivity } from './conversation-activity'

/** 轮询间隔。 */
const POLL_INTERVAL_MS = 1_500
/** 图片生成的整体超时。 */
const IMAGE_TIMEOUT_MS = 10 * 60_000
/** 视频生成的整体超时（供应商侧通常更慢）。 */
const VIDEO_TIMEOUT_MS = 30 * 60_000
/** 连续轮询失败多少次后判定为失败。 */
const MAX_POLL_FAILURES = 4
/** 单次轮询请求的超时。 */
const POLL_REQUEST_TIMEOUT_MS = 30_000

/** 侧车返回的附件元数据线上格式；可选字段可能为 null。 */
export interface UploadMetaWire {
  id: string
  name: string
  mime: string
  size: number
  kind: string
  thumbnailDataUrl?: string | null
  warning?: string | null
  createdAt: string
}

/** 侧车返回的生成任务快照。 */
interface GenerationJobWire {
  /** 任务 ID，用于后续轮询与取消。 */
  id: string
  /** 任务状态。 */
  status: GenerationStatus
  /** 进度百分比，0–100。 */
  progress: number
  /** 阶段说明。 */
  message?: string | null
  /** 成功时的产物元数据。 */
  attachment?: UploadMetaWire | null
  /** 失败时的错误详情。 */
  error?: { code: string; message: string; retryable?: boolean } | null
}

/** 主进程内跟踪中的生成任务。 */
interface ActiveGeneration {
  /** 前端请求 ID。 */
  requestId: string
  /** 所属会话。 */
  conversationId: string
  /** 承载结果的助手消息。 */
  assistantMessageId: string
  /** 供应商 ID（轮询时用于代理解析）。 */
  providerId: string
  /** 侧车任务 ID。 */
  jobId: string
  /** 生成类别，决定超时时间。 */
  kind: GenerationKind
  /** 已到达的最大进度，用于避免进度回退。 */
  progress: number
  /** 取消轮询与在途请求。 */
  controller: AbortController
  /** 是否已进入终态；终态后轮询循环不再写入。 */
  finished: boolean
}

/** 线上格式转换为领域对象；未知 kind 回退为 image。 */
export function toAttachmentMeta(wire: UploadMetaWire): AttachmentMeta {
  const kind: AttachmentKind =
    wire.kind === 'image' || wire.kind === 'video' || wire.kind === 'document'
      ? wire.kind
      : 'image'
  return {
    id: wire.id,
    name: wire.name,
    mime: wire.mime,
    size: wire.size,
    kind,
    ...(wire.thumbnailDataUrl ? { thumbnailDataUrl: wire.thumbnailDataUrl } : {}),
    ...(wire.warning ? { warning: wire.warning } : {}),
    createdAt: wire.createdAt
  }
}

/** 可被取消信号提前唤醒的延时；取消时立即 resolve，让轮询循环尽快退出。 */
function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve()
      return
    }
    const timer = setTimeout(finish, ms)
    function finish(): void {
      clearTimeout(timer)
      signal.removeEventListener('abort', finish)
      resolve()
    }
    signal.addEventListener('abort', finish, { once: true })
  })
}

/** 生成任务的生命周期管理。 */
export class GenerationService {
  /** 请求 ID → 正在跟踪的任务。 */
  private readonly active = new Map<string, ActiveGeneration>()

  constructor(
    private readonly conversations: ConversationRepository,
    private readonly messages: MessageRepository,
    private readonly attachments: AttachmentRepository,
    private readonly api: ApiProxy,
    private readonly activity: ConversationActivity,
    private readonly broadcast: (push: GenerationProgressPush) => void
  ) {}

  /**
   * 发起一次生成。
   *
   * 先写入用户提示消息与助手占位（`streaming`），再提交侧车任务。
   * 提交失败时把占位标记为错误并通知前端，避免留下永久“生成中”的消息。
   */
  async start(input: GenerationStartInput): Promise<GenerationStartResult> {
    const conversation = this.conversations.get(input.conversationId)
    if (!conversation) throw new Error('会话不存在')

    this.activity.acquire(input.conversationId, input.requestId)
    let started = false
    let assistantMessageId = ''
    try {
      const priorMessages = this.messages.list(input.conversationId)
      const userMessage = this.messages.create({
        conversationId: input.conversationId,
        role: 'user',
        content: input.prompt
      })
      // 仅在首个消息且仍是默认标题时自动命名。
      if (priorMessages.length === 0 && conversation.title === '新会话') {
        this.conversations.rename(
          input.conversationId,
          input.prompt.trim().replace(/\s+/g, ' ').slice(0, 30)
        )
      }
      this.conversations.updateModel(input.conversationId, input.providerId, input.model)
      this.conversations.touch(input.conversationId)

      // 参数快照随消息持久化，重试与刷新后展示都依赖它。
      const generation: MessageGeneration = {
        kind: input.kind,
        providerId: input.providerId,
        model: input.model,
        prompt: input.prompt,
        ...(input.size ? { size: input.size } : {}),
        ...(input.durationSeconds ? { durationSeconds: input.durationSeconds } : {})
      }
      const assistant = this.messages.create({
        conversationId: input.conversationId,
        role: 'assistant',
        status: 'streaming',
        generation
      })
      assistantMessageId = assistant.id

      const jobId = await this.submitJob(input)
      this.track({
        requestId: input.requestId,
        conversationId: input.conversationId,
        assistantMessageId: assistant.id,
        providerId: input.providerId,
        jobId,
        kind: input.kind,
        progress: 5
      })
      started = true
      return { userMessageId: userMessage.id, assistantMessageId: assistant.id }
    } catch (error) {
      const message = (error as Error).message || '无法开始生成'
      if (assistantMessageId) {
        this.messages.finalize(assistantMessageId, {
          content: '',
          status: 'error',
          error: { code: 'generation_start_failed', message, retryable: true }
        })
        this.broadcast({
          requestId: input.requestId,
          conversationId: input.conversationId,
          assistantMessageId,
          status: 'failed',
          progress: 0,
          error: { code: 'generation_start_failed', message, retryable: true }
        })
      }
      throw error
    } finally {
      if (!started) this.activity.release(input.conversationId, input.requestId)
    }
  }

  /**
   * 重试失败或已取消的生成。
   *
   * 复用原消息的参数快照原地重置，不新增用户消息；`keepGeneration` 保证
   * 参数不会在重置时被清掉。
   */
  async retry(input: GenerationRetryInput): Promise<GenerationStartResult> {
    const conversation = this.conversations.get(input.conversationId)
    if (!conversation) throw new Error('会话不存在')
    const target = this.messages.get(input.assistantMessageId)
    if (!target || target.conversationId !== input.conversationId) {
      throw new Error('消息不存在')
    }
    if (target.role !== 'assistant' || !target.generation) {
      throw new Error('该消息不是生成结果')
    }
    if (target.status === 'streaming') throw new Error('正在生成中')
    const generation = target.generation

    this.activity.acquire(input.conversationId, input.requestId)
    let started = false
    try {
      const reset = this.messages.beginRegeneration(target.id, true)
      this.conversations.updateModel(
        input.conversationId,
        generation.providerId,
        generation.model
      )
      this.conversations.touch(input.conversationId)

      const jobId = await this.submitJob({
        conversationId: input.conversationId,
        providerId: generation.providerId,
        model: generation.model,
        kind: generation.kind,
        prompt: generation.prompt,
        ...(generation.size ? { size: generation.size } : {}),
        ...(generation.durationSeconds
          ? { durationSeconds: generation.durationSeconds }
          : {})
      })
      this.track({
        requestId: input.requestId,
        conversationId: input.conversationId,
        assistantMessageId: reset.id,
        providerId: generation.providerId,
        jobId,
        kind: generation.kind,
        progress: 5
      })
      started = true
      // 重试不产生新的用户消息，两个 ID 都指向被重置的消息。
      return { userMessageId: reset.id, assistantMessageId: reset.id }
    } catch (error) {
      const message = (error as Error).message || '无法重新生成'
      this.messages.finalize(target.id, {
        content: '',
        status: 'error',
        error: { code: 'generation_start_failed', message, retryable: true }
      })
      this.broadcast({
        requestId: input.requestId,
        conversationId: input.conversationId,
        assistantMessageId: target.id,
        status: 'failed',
        progress: 0,
        error: { code: 'generation_start_failed', message, retryable: true }
      })
      throw error
    } finally {
      if (!started) this.activity.release(input.conversationId, input.requestId)
    }
  }

  /** 用户主动取消：本地立即生效，同时尽力通知侧车停止远端任务。 */
  async cancel(requestId: string): Promise<void> {
    const active = this.active.get(requestId)
    if (!active || active.finished) return
    active.finished = true
    active.controller.abort()
    await this.cancelRemote(active)
    this.messages.finalize(active.assistantMessageId, {
      content: '',
      status: 'cancelled'
    })
    this.broadcast({
      requestId: active.requestId,
      conversationId: active.conversationId,
      assistantMessageId: active.assistantMessageId,
      status: 'cancelled',
      progress: active.progress,
      message: '已取消'
    })
    this.release(active)
  }

  /** 退出时取消全部任务；不等待远端确认。 */
  cancelAll(): void {
    for (const active of this.active.values()) {
      active.finished = true
      active.controller.abort()
      this.release(active)
    }
  }

  /** 登记任务、推送初始“排队中”状态并启动轮询。 */
  private track(input: Omit<ActiveGeneration, 'controller' | 'finished'>): void {
    const active: ActiveGeneration = {
      ...input,
      controller: new AbortController(),
      finished: false
    }
    this.active.set(input.requestId, active)
    this.broadcast({
      requestId: input.requestId,
      conversationId: input.conversationId,
      assistantMessageId: input.assistantMessageId,
      status: 'queued',
      progress: input.progress,
      message: '排队中'
    })
    void this.poll(active)
  }

  /** 提交任务到侧车并返回任务 ID；缺少 ID 视为失败。 */
  private async submitJob(request: {
    conversationId: string
    providerId: string
    model: string
    kind: GenerationKind
    prompt: string
    size?: string
    durationSeconds?: number
  }): Promise<string> {
    const result = await this.api.requestJson<{ jobId: string }>('/v1/generation/jobs', {
      method: 'POST',
      body: request,
      providerId: request.providerId,
      timeoutMs: 60_000
    })
    if (!result?.jobId) throw new Error('本地服务未返回生成任务 ID')
    return result.jobId
  }

  /**
   * 轮询任务直到终态。
   *
   * 只在排队/运行且状态键变化时推送进度，避免重复事件；终态由
   * `succeed`/`fail`/取消分支统一处理并释放会话锁。
   */
  private async poll(active: ActiveGeneration): Promise<void> {
    const timeout = active.kind === 'image' ? IMAGE_TIMEOUT_MS : VIDEO_TIMEOUT_MS
    const startedAt = Date.now()
    let failures = 0
    let lastKey = ''

    for (;;) {
      await delay(POLL_INTERVAL_MS, active.controller.signal)
      // 等待期间可能已被取消或结束。
      if (active.finished || active.controller.signal.aborted) return

      if (Date.now() - startedAt > timeout) {
        active.finished = true
        active.controller.abort()
        await this.cancelRemote(active)
        this.fail(active, {
          code: 'generation_timeout',
          message:
            active.kind === 'image'
              ? '图片生成超时，请重试'
              : '视频生成超过 30 分钟仍未完成，请重试',
          retryable: true
        })
        return
      }

      let state: GenerationJobWire
      try {
        state = await this.api.requestJson<GenerationJobWire>(
          `/v1/generation/jobs/${encodeURIComponent(active.jobId)}`,
          {
            providerId: active.providerId,
            signal: active.controller.signal,
            timeoutMs: POLL_REQUEST_TIMEOUT_MS
          }
        )
      } catch (error) {
        if (active.finished || active.controller.signal.aborted) return
        // 404 表示侧车已不认识该任务（例如侧车重启），重试也不会恢复。
        if (error instanceof ApiError && error.status === 404) {
          active.finished = true
          this.fail(active, {
            code: 'job_lost',
            message: '生成任务已丢失（本地服务可能已重启），请重试',
            retryable: true
          })
          return
        }
        // 网络抖动允许有限次重试，避免偶发失败直接终止长任务。
        failures += 1
        if (failures >= MAX_POLL_FAILURES) {
          active.finished = true
          this.fail(active, {
            code: 'poll_failed',
            message: `无法获取生成进度：${(error as Error).message}`,
            retryable: true
          })
          return
        }
        continue
      }

      failures = 0
      // 供应商偶尔会返回更低的进度，这里保持单调递增。
      active.progress = Math.max(active.progress, state.progress)
      const key = `${state.status}:${state.progress}:${state.message ?? ''}`
      if (key !== lastKey && (state.status === 'queued' || state.status === 'running')) {
        lastKey = key
        this.broadcast({
          requestId: active.requestId,
          conversationId: active.conversationId,
          assistantMessageId: active.assistantMessageId,
          status: state.status,
          progress: state.progress,
          ...(state.message ? { message: state.message } : {})
        })
      }

      if (state.status === 'succeeded') {
        this.succeed(active, state)
        return
      }
      if (state.status === 'failed') {
        active.finished = true
        this.fail(
          active,
          state.error ?? {
            code: 'generation_failed',
            message: '生成失败，请重试',
            retryable: true
          }
        )
        return
      }
      if (state.status === 'cancelled') {
        // 侧车已确认取消（可能由其他入口触发），本地同步收尾。
        active.finished = true
        active.controller.abort()
        this.messages.finalize(active.assistantMessageId, {
          content: '',
          status: 'cancelled'
        })
        this.broadcast({
          requestId: active.requestId,
          conversationId: active.conversationId,
          assistantMessageId: active.assistantMessageId,
          status: 'cancelled',
          progress: active.progress,
          message: '已取消'
        })
        this.release(active)
        return
      }
    }
  }

  /** 成功收尾：保存附件元数据、把助手消息置为完成并推送 100%。 */
  private succeed(active: ActiveGeneration, state: GenerationJobWire): void {
    if (active.finished) return
    active.finished = true
    const wire = state.attachment
    if (!wire) {
      this.fail(active, {
        code: 'empty_result',
        message: '生成完成但未返回文件，请重试',
        retryable: true
      })
      return
    }
    const meta = toAttachmentMeta(wire)
    try {
      this.attachments.save(active.conversationId, meta)
      this.messages.finalize(active.assistantMessageId, {
        content: '',
        attachments: [meta],
        status: 'complete'
      })
    } catch (error) {
      this.fail(active, {
        code: 'save_failed',
        message: `保存生成结果失败：${(error as Error).message}`,
        retryable: true
      })
      return
    }
    this.broadcast({
      requestId: active.requestId,
      conversationId: active.conversationId,
      assistantMessageId: active.assistantMessageId,
      status: 'succeeded',
      progress: 100
    })
    this.release(active)
  }

  /** 失败收尾：写入错误状态并通知前端。 */
  private fail(active: ActiveGeneration, error: MessageError): void {
    if (!active.finished) active.finished = true
    this.messages.finalize(active.assistantMessageId, {
      content: '',
      status: 'error',
      error
    })
    this.broadcast({
      requestId: active.requestId,
      conversationId: active.conversationId,
      assistantMessageId: active.assistantMessageId,
      status: 'failed',
      progress: active.progress,
      error
    })
    this.release(active)
  }

  /** 释放会话锁并从活动表移除；只有表内仍是本任务时才删除。 */
  private release(active: ActiveGeneration): void {
    this.activity.release(active.conversationId, active.requestId)
    if (this.active.get(active.requestId) === active) {
      this.active.delete(active.requestId)
    }
  }

  /** 通知侧车取消远端任务；失败可忽略，因为本地取消已经生效。 */
  private async cancelRemote(active: ActiveGeneration): Promise<void> {
    try {
      await this.api.requestJson<void>(
        `/v1/generation/jobs/${encodeURIComponent(active.jobId)}/cancel`,
        {
          method: 'POST',
          providerId: active.providerId,
          timeoutMs: 10_000
        }
      )
    } catch {
      // 侧车可能已丢失该任务；本地取消仍然有效。
    }
  }
}
