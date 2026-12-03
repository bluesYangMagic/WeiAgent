/**
 * 消息仓储。
 *
 * 消息中的附件、用量、错误与生成参数以 JSON 文本存储在单列中；读取时容错解析。
 * 同时提供“可回传给模型的对话历史”与“原地重新生成”这两类业务操作。
 */
import { randomUUID } from 'node:crypto'
import type { AttachmentMeta } from '@shared/domain/attachment'
import type { MessageGeneration } from '@shared/domain/generation'
import type {
  Message,
  MessageFeedback,
  MessageRole,
  MessageStatus,
  TokenUsage
} from '@shared/domain/message'
import type { Database } from '../storage/database'

/** 数据库行结构（snake_case），JSON 字段保持原始字符串。 */
interface MessageRow {
  id: string
  conversation_id: string
  role: MessageRole
  content: string
  reasoning: string | null
  attachments: string
  usage: string | null
  status: MessageStatus
  error: string | null
  feedback: string | null
  generation: string | null
  created_at: string
}

/** 解析 JSON 列；空值与损坏内容都返回给定的兜底值。 */
function parseJson<T>(value: string | null, fallback: T): T {
  if (!value) return fallback
  try {
    return JSON.parse(value) as T
  } catch {
    return fallback
  }
}

/** 行记录转换为领域对象；空值字段按“不存在”处理而不是返回 null。 */
function toMessage(row: MessageRow): Message {
  const usage = parseJson<TokenUsage | null>(row.usage, null)
  const error = parseJson<Message['error'] | null>(row.error, null)
  // 数据库里可能是历史遗留的任意字符串，只接受两种合法反馈。
  const feedback: MessageFeedback | null =
    row.feedback === 'like' || row.feedback === 'dislike' ? row.feedback : null
  const generation = parseJson<MessageGeneration | null>(row.generation, null)
  return {
    id: row.id,
    conversationId: row.conversation_id,
    role: row.role,
    content: row.content,
    ...(row.reasoning ? { reasoning: row.reasoning } : {}),
    attachments: parseJson<AttachmentMeta[]>(row.attachments, []),
    ...(usage ? { usage } : {}),
    status: row.status,
    ...(error ? { error } : {}),
    ...(feedback ? { feedback } : {}),
    ...(generation ? { generation } : {}),
    createdAt: row.created_at
  }
}

/** 新建消息时可指定的字段；其余取默认值。 */
export interface CreateMessageInput {
  /** 所属会话 ID。 */
  conversationId: string
  /** 消息角色。 */
  role: MessageRole
  /** 初始文本，默认空字符串。 */
  content?: string
  /** 随消息携带的附件，默认空数组。 */
  attachments?: AttachmentMeta[]
  /** 初始状态，默认 `complete`。 */
  status?: MessageStatus
  /** 生成类消息的参数快照。 */
  generation?: MessageGeneration
  /** 由调用方预生成的 ID（例如先占位再流式填充），默认随机 UUID。 */
  id?: string
}

/** 消息的读写与状态流转。 */
export class MessageRepository {
  constructor(private readonly database: Database) {}

  /** 按时间顺序读取会话内全部消息。 */
  list(conversationId: string): Message[] {
    const rows = this.database.db
      .prepare(
        `SELECT id, conversation_id, role, content, reasoning, attachments, usage, status, error, feedback, generation, created_at
         FROM messages WHERE conversation_id = ? ORDER BY created_at ASC, rowid ASC`
      )
      .all(conversationId) as unknown as MessageRow[]
    return rows.map(toMessage)
  }

  /** 按 ID 读取单条消息；不存在返回 null。 */
  get(id: string): Message | null {
    const row = this.database.db
      .prepare(
        `SELECT id, conversation_id, role, content, reasoning, attachments, usage, status, error, feedback, generation, created_at
         FROM messages WHERE id = ?`
      )
      .get(id) as unknown as MessageRow | undefined
    return row ? toMessage(row) : null
  }

  /** 插入一条消息并返回领域对象。 */
  create(input: CreateMessageInput): Message {
    const message: Message = {
      id: input.id ?? randomUUID(),
      conversationId: input.conversationId,
      role: input.role,
      content: input.content ?? '',
      attachments: input.attachments ?? [],
      status: input.status ?? 'complete',
      ...(input.generation ? { generation: input.generation } : {}),
      createdAt: new Date().toISOString()
    }
    this.database.db
      .prepare(
        `INSERT INTO messages
         (id, conversation_id, role, content, reasoning, attachments, usage, status, error, generation, created_at)
         VALUES (?, ?, ?, ?, NULL, ?, NULL, ?, NULL, ?, ?)`
      )
      .run(
        message.id,
        message.conversationId,
        message.role,
        message.content,
        JSON.stringify(message.attachments),
        message.status,
        message.generation ? JSON.stringify(message.generation) : null,
        message.createdAt
      )
    return message
  }

  /**
   * 写入流式结束后的最终状态。
   *
   * `attachments` 只在被显式传入时更新，避免重新生成时误清空已有附件。
   */
  finalize(
    id: string,
    patch: {
      content?: string
      reasoning?: string
      usage?: TokenUsage
      status: MessageStatus
      error?: Message['error']
      attachments?: AttachmentMeta[]
    }
  ): void {
    this.database.db
      .prepare(
        `UPDATE messages SET content = ?, reasoning = ?, usage = ?, status = ?, error = ?${
          patch.attachments ? ', attachments = ?' : ''
        }
         WHERE id = ?`
      )
      .run(
        ...[
          patch.content ?? '',
          patch.reasoning ?? null,
          patch.usage ? JSON.stringify(patch.usage) : null,
          patch.status,
          patch.error ? JSON.stringify(patch.error) : null,
          ...(patch.attachments ? [JSON.stringify(patch.attachments)] : []),
          id
        ]
      )
  }

  /** 设置点赞/点踩；只允许作用于已完成的助手消息。 */
  setFeedback(id: string, feedback: MessageFeedback | null): void {
    const result = this.database.db
      .prepare(
        `UPDATE messages SET feedback = ?
         WHERE id = ? AND role = 'assistant' AND status <> 'streaming'`
      )
      .run(feedback, id)
    if (Number(result.changes) === 0) {
      throw new Error('无法更新该消息的反馈')
    }
  }

  /**
   * 把一条助手消息重置为流式占位，用于原地重新生成。
   *
   * 保留 id 与 created_at 以维持排序与渲染 key；内容、附件、用量、错误与反馈
   * 都属于被替换的旧回答，需要清空。若原本是生成消息，可通过
   * `keepGeneration` 保留参数快照，供重试使用。
   */
  beginRegeneration(id: string, keepGeneration = false): Message {
    const result = this.database.db
      .prepare(
        `UPDATE messages
         SET content = '', reasoning = NULL, usage = NULL, status = 'streaming',
             error = NULL, feedback = NULL, attachments = '[]'${
               keepGeneration ? '' : ', generation = NULL'
             }
         WHERE id = ? AND role = 'assistant' AND status <> 'streaming'`
      )
      .run(id)
    if (Number(result.changes) === 0) {
      throw new Error('无法重新生成该回复')
    }
    const message = this.get(id)
    if (!message) throw new Error('消息不存在')
    return message
  }

  /**
   * 返回可回传给模型的历史消息。
   *
   * 排除助手占位、失败与已取消的部分回答，避免把半截回复当成上下文；
   * 同时排除生成类助手消息及其对应的 user 提示——生成的媒体不是对话
   * 轮次，回传会让模型看到悬空/连续的 user 消息，也等于把本地生成的
   * 附件重新发出去。
   */
  history(conversationId: string): Message[] {
    const list = this.list(conversationId)
    return list.filter((m, index) => {
      // 生成任务会写入「user 提示 + generation assistant」；两者都不是
      // 聊天轮次，必须一起排除，否则模型会看到悬空/连续的 user 消息。
      if (m.role === 'user') {
        const next = list[index + 1]
        if (next?.role === 'assistant' && next.generation) return false
      }
      return (
        (m.role === 'user' || m.role === 'assistant') &&
        (m.role === 'user' || m.status === 'complete') &&
        !(m.role === 'assistant' && m.generation)
      )
    })
  }
}
