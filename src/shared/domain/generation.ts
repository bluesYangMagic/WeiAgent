/**
 * 图片/视频生成的领域类型。
 *
 * 生成任务由侧车异步执行，主进程轮询并通过 `generation:stream` 推送进度。
 */
import type { MessageError } from './message'

/** 生成任务类别。 */
export type GenerationKind = 'image' | 'video'

/** 生成任务状态机：排队 → 运行 → 成功/失败/取消。 */
export type GenerationStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled'

/** 持久化在承载生成结果的助手消息上，用于重试与展示。 */
export interface MessageGeneration {
  /** 生成类别。 */
  kind: GenerationKind
  /** 供应商 ID。 */
  providerId: string
  /** 模型 ID。 */
  model: string
  /** 用户提交的提示词。 */
  prompt: string
  /** 请求的尺寸（图片或视频）。 */
  size?: string
  /** 请求的视频时长，单位为秒。 */
  durationSeconds?: number
}

/** 发起生成任务的请求体。 */
export interface GenerationStartRequest {
  /** 前端生成的请求 ID，用于关联进度推送与取消。 */
  requestId: string
  /** 目标会话 ID。 */
  conversationId: string
  /** 供应商 ID。 */
  providerId: string
  /** 模型 ID。 */
  model: string
  /** 生成类别。 */
  kind: GenerationKind
  /** 提示词。 */
  prompt: string
  /** 可选尺寸。 */
  size?: string
  /** 可选时长，单位为秒。 */
  durationSeconds?: number
}

/** 发起生成后返回的消息 ID。 */
export interface GenerationStartResult {
  /** 新建的用户消息 ID（承载提示词）。 */
  userMessageId: string
  /** 新建的助手消息 ID（先占位，成功后填充附件）。 */
  assistantMessageId: string
}

/** 重试一次失败生成的请求体。 */
export interface GenerationRetryRequest {
  /** 前端生成的请求 ID。 */
  requestId: string
  /** 所在会话 ID。 */
  conversationId: string
  /** 要重试的助手消息 ID。 */
  assistantMessageId: string
}

/** 主进程推送给渲染进程的进度事件。 */
export interface GenerationProgressPush {
  /** 关联的请求 ID。 */
  requestId: string
  /** 所在会话 ID。 */
  conversationId: string
  /** 助手消息 ID。 */
  assistantMessageId: string
  /** 当前状态。 */
  status: GenerationStatus
  /** 进度百分比，取值 0–100。 */
  progress: number
  /** 人类可读的阶段说明，例如“排队中”/“生成中”。 */
  message?: string
  /** 失败时的错误详情。 */
  error?: MessageError
}

/** 生成成功后的媒体产物，用于渲染附件卡片。 */
export interface GenerationArtifact {
  /** 侧车生成的附件 ID。 */
  attachmentId: string
  /** 文件名。 */
  name: string
  /** MIME 类型。 */
  mime: string
  /** 产物类别。 */
  kind: GenerationKind
  /** 字节数。 */
  size: number
  /** 缩略图 data URL。 */
  thumbnailDataUrl?: string
}
