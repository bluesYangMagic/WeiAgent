/**
 * 对话请求/响应的领域类型。
 *
 * 主进程通过 IPC 接收这些结构，并用 `src/shared/ipc/contracts.ts` 的 zod
 * schema 做边界校验；这里保持纯类型，避免把 zod 带入不必要的模块。
 */

/**
 * 推理强度档位。
 *
 * - low：快速回答，思考预算最小；
 * - medium：默认档，兼顾速度与质量；
 * - high：复杂任务，允许更长的思考；
 * - max：尽可能深的思考；不支持的供应商会映射到其最高档。
 */
export type ReasoningEffort = 'low' | 'medium' | 'high' | 'max'

/** 单次请求可覆盖的对话参数；缺省时由侧车按供应商默认值处理。 */
export interface ChatOptions {
  /** 单次请求的系统提示词；提供时替换内置提示与全局提示。 */
  systemPrompt?: string
  /** 采样温度，取值 0–2；推理模型、Anthropic 与 DeepSeek 思考模式会忽略该值。 */
  temperature?: number
  /** 输出 token 上限；缺省时由供应商按模型默认值处理。 */
  maxTokens?: number
  /** 推理强度；缺省时使用全局设置或供应商默认值。 */
  reasoningEffort?: ReasoningEffort
}

/** 发送一条聊天消息的请求体。 */
export interface ChatSendRequest {
  /** 前端生成的请求 ID，用于关联流式推送与取消操作。 */
  requestId: string
  /** 目标会话 ID。 */
  conversationId: string
  /** 供应商 ID。 */
  providerId: string
  /** 模型 ID。 */
  model: string
  /** 用户文本内容，可为空字符串（仅附件消息）。 */
  content: string
  /** 已上传附件的 ID 列表，顺序即发送顺序。 */
  attachmentIds: string[]
  /** 可选的单次参数覆盖。 */
  options?: ChatOptions
}

/** 发送成功后返回的消息 ID，便于前端立即定位占位消息。 */
export interface ChatSendResult {
  /** 新建的用户消息 ID。 */
  userMessageId: string
  /** 新建的助手消息 ID。 */
  assistantMessageId: string
}

/** 重新生成某条助手消息的请求体。 */
export interface ChatRegenerateRequest {
  /** 前端生成的请求 ID。 */
  requestId: string
  /** 所在会话 ID。 */
  conversationId: string
  /** 要替换的助手消息 ID。 */
  assistantMessageId: string
  /** 重新生成时沿用输入区当前的参数覆盖。 */
  options?: ChatOptions
}

/** 重新生成后返回的助手消息 ID（通常与原 ID 相同）。 */
export interface ChatRegenerateResult {
  /** 助手消息 ID。 */
  assistantMessageId: string
}
