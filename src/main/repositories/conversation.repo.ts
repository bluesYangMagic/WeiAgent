/**
 * 会话仓储。
 *
 * 会话固定绑定供应商与模型；所有写操作都会刷新 `updated_at`，
 * 列表按最近更新时间倒序返回。
 */
import { randomUUID } from 'node:crypto'
import type { Conversation } from '@shared/domain/conversation'
import type { Database } from '../storage/database'

/** 数据库行结构（snake_case），仅在仓储内部使用。 */
interface ConversationRow {
  id: string
  title: string
  provider_id: string
  model: string
  skill_ids: string | null
  created_at: string
  updated_at: string
}

/** 容错解析技能 ID 数组；损坏或非数组一律按 null（使用默认）。 */
function parseSkillIds(raw: string | null | undefined): string[] | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return null
    return parsed.filter((item): item is string => typeof item === 'string')
  } catch {
    return null
  }
}

/** 行记录转换为领域对象（snake_case → camelCase）。 */
function toConversation(row: ConversationRow): Conversation {
  return {
    id: row.id,
    title: row.title,
    providerId: row.provider_id,
    model: row.model,
    skillIds: parseSkillIds(row.skill_ids),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

/** 会话的增删改查。 */
export class ConversationRepository {
  constructor(private readonly database: Database) {}

  /** 列出全部会话，最近更新的排在前面。 */
  list(): Conversation[] {
    const rows = this.database.db
      .prepare(
        'SELECT id, title, provider_id, model, skill_ids, created_at, updated_at FROM conversations ORDER BY updated_at DESC'
      )
      .all() as unknown as ConversationRow[]
    return rows.map(toConversation)
  }

  /** 按 ID 读取会话；不存在返回 null。 */
  get(id: string): Conversation | null {
    const row = this.database.db
      .prepare(
        'SELECT id, title, provider_id, model, skill_ids, created_at, updated_at FROM conversations WHERE id = ?'
      )
      .get(id) as unknown as ConversationRow | undefined
    return row ? toConversation(row) : null
  }

  /** 新建会话；标题为空时使用默认中文标题。 */
  create(input: { providerId: string; model: string; title?: string }): Conversation {
    const now = new Date().toISOString()
    const conversation: Conversation = {
      id: randomUUID(),
      title: input.title?.trim() || '新会话',
      providerId: input.providerId,
      model: input.model,
      skillIds: null,
      createdAt: now,
      updatedAt: now
    }
    this.database.db
      .prepare(
        `INSERT INTO conversations (id, title, provider_id, model, skill_ids, created_at, updated_at)
         VALUES (?, ?, ?, ?, NULL, ?, ?)`
      )
      .run(
        conversation.id,
        conversation.title,
        conversation.providerId,
        conversation.model,
        conversation.createdAt,
        conversation.updatedAt
      )
    return conversation
  }

  /**
   * 设置会话显式启用的技能；`null` 表示恢复默认。
   * 不刷新 `updated_at`，避免切换技能改变侧栏排序。
   */
  setSkills(id: string, skillIds: string[] | null): void {
    const value =
      skillIds === null
        ? null
        : JSON.stringify([
            ...new Set(skillIds.filter((item) => typeof item === 'string'))
          ])
    this.database.db
      .prepare('UPDATE conversations SET skill_ids = ? WHERE id = ?')
      .run(value, id)
  }

  /** 切换会话绑定的供应商与模型，并刷新更新时间。 */
  updateModel(id: string, providerId: string, model: string): void {
    const now = new Date().toISOString()
    this.database.db
      .prepare(
        'UPDATE conversations SET provider_id = ?, model = ?, updated_at = ? WHERE id = ?'
      )
      .run(providerId, model, now, id)
  }

  /** 重命名会话。 */
  rename(id: string, title: string): void {
    this.database.db
      .prepare('UPDATE conversations SET title = ?, updated_at = ? WHERE id = ?')
      .run(title, new Date().toISOString(), id)
  }

  /** 仅刷新更新时间（有新消息或生成进度时调用）。 */
  touch(id: string): void {
    this.database.db
      .prepare('UPDATE conversations SET updated_at = ? WHERE id = ?')
      .run(new Date().toISOString(), id)
  }

  /** 删除会话及其附件记录；消息由外键级联删除。 */
  delete(id: string): void {
    // attachments 表早于外键约束存在，没有级联，需要显式清理；
    // 开启 foreign_keys 后消息会随会话级联删除。
    this.database.db.prepare('DELETE FROM attachments WHERE conversation_id = ?').run(id)
    this.database.db.prepare('DELETE FROM conversations WHERE id = ?').run(id)
  }
}
