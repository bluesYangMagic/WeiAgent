/**
 * 消息的领域类型。
 *
 * 消息由主进程持久化，流式期间状态为 `streaming`，结束后转为终态之一。
 */
import type { AttachmentMeta } from './attachment'
import type { MessageGeneration } from './generation'

/** 消息角色。 */
export type MessageRole = 'user' | 'assistant' | 'system'

/** 消息状态；`streaming` 是唯一非终态，其余都可安全展示。 */
export type MessageStatus = 'streaming' | 'complete' | 'error' | 'cancelled'

/** 用户对助手消息的反馈。 */
export type MessageFeedback = 'like' | 'dislike'

/** 单次请求的 token 用量，由供应商在流末尾返回。 */
export interface TokenUsage {
  /** 输入 token 数。 */
  inputTokens: number
  /** 输出 token 数。 */
  outputTokens: number
}

/** 失败消息携带的结构化错误，`code` 用于前端分类处理。 */
export interface MessageError {
  /** 错误码，例如 `model_not_found`、`invalid_request`。 */
  code: string
  /** 可直接展示给用户的错误描述。 */
  message: string
  /** 是否值得重试；缺省视为不可重试。 */
  retryable?: boolean
}

/** 一条持久化的对话消息。 */
export interface Message {
  /** 消息 ID。 */
  id: string
  /** 所属会话 ID。 */
  conversationId: string
  /** 消息角色。 */
  role: MessageRole
  /** 文本内容；流式期间持续增长。 */
  content: string
  /** 推理模型返回的思考内容，单独展示。 */
  reasoning?: string
  /** 随消息发送或由生成产生的附件。 */
  attachments: AttachmentMeta[]
  /** token 用量，仅在供应商返回时存在。 */
  usage?: TokenUsage
  /** 当前状态。 */
  status: MessageStatus
  /** 失败时的错误详情。 */
  error?: MessageError
  /** 用户反馈；为空表示未反馈。 */
  feedback?: MessageFeedback
  /** 生成类消息附带的参数快照，用于重试。 */
  generation?: MessageGeneration
  /** 创建时间的 ISO 8601 字符串。 */
  createdAt: string
}
