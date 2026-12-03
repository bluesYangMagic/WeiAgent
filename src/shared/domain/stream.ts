/**
 * 流式推送与侧车状态的领域类型。
 *
 * 侧车输出的供应商差异在这里被归一化为统一的 `UnifiedStreamEvent`，
 * 渲染进程只需处理这一种事件流。
 */
import type { AttachmentMeta } from './attachment'
import type { MessageError } from './message'

/** 一次工具调用；内置 generate_image 由侧车执行，其余仅展示。 */
export interface ToolCall {
  /** 供应商返回的调用 ID，部分供应商不提供。 */
  id?: string
  /** 工具名称。 */
  name: string
  /** JSON 字符串形式的参数。 */
  arguments: string
}

/** 内置生图工具的阶段进度。 */
export interface GenerationProgressEvent {
  type: 'generation-progress'
  /** 关联的工具调用 ID；供应商未提供时缺省。 */
  callId?: string
  /** 排队或生成中。 */
  status: 'queued' | 'running'
  /** 进度百分比，0–100。 */
  progress: number
  /** 阶段说明。 */
  message?: string
}

/** 内置生图工具的终态；`attachment` 与 `error` 必有其一。 */
export interface GenerationResultEvent {
  type: 'generation-result'
  /** 关联的工具调用 ID；供应商未提供时缺省。 */
  callId?: string
  /** 成功时已入库的媒体附件。 */
  attachment?: AttachmentMeta
  /** 失败时的结构化原因。 */
  error?: MessageError
}

/** 内置工具的一次执行结果，交接时用于重建历史。 */
export interface ToolResult {
  callId: string
  name: string
  content: string
}

/** 客户端工具交接：侧车声明了调用，但执行权交给主进程。 */
export interface ToolHandoffEvent {
  type: 'tool-handoff'
  /** 本轮全部工具调用，顺序与模型输出一致。 */
  calls: ToolCall[]
  /** 侧车已执行完的内置工具结果。 */
  results: ToolResult[]
  /** 工具调用之前的助手正文。 */
  assistantText: string
}

/** 图片识别工具的状态；在聊天模型开始输出之前推送。 */
export interface VisionStatusEvent {
  type: 'vision-status'
  /** describing：正在识别；done：全部完成；failed：至少一张失败。 */
  status: 'describing' | 'done' | 'failed'
  /** 已处理（成功或失败）的图片数。 */
  completed: number
  /** 需要识别的图片总数。 */
  total: number
  /** 面向用户的补充说明。 */
  message?: string
}

/** 归一化后的流式事件。 */
export type UnifiedStreamEvent =
  // 正文增量
  | { type: 'text-delta'; text: string }
  // 推理内容增量
  | { type: 'reasoning-delta'; text: string }
  // 工具调用（完整参数，非增量）
  | { type: 'tool-call'; call: ToolCall }
  // 内置生图工具的进度
  | GenerationProgressEvent
  // 内置生图工具的终态
  | GenerationResultEvent
  // 图片识别工具的状态
  | VisionStatusEvent
  // 客户端工具交接
  | ToolHandoffEvent
  // token 用量
  | { type: 'usage'; inputTokens: number; outputTokens: number }
  // 流内错误
  | { type: 'error'; code: string; message: string; retryable?: boolean }
  // 正常结束标记
  | { type: 'done' }

/** 主进程通过 IPC 推送给渲染进程的流式事件包裹。 */
export interface StreamPush {
  /** 对应的请求 ID。 */
  requestId: string
  /** 归一化事件。 */
  event: UnifiedStreamEvent
}

/** 侧车生命周期状态。 */
export type SidecarStatus = 'starting' | 'ready' | 'error' | 'stopped'

/** 侧车状态变化推送。 */
export interface SidecarStatusPush {
  /** 当前状态。 */
  status: SidecarStatus
  /** 错误时的补充说明。 */
  message?: string
}
