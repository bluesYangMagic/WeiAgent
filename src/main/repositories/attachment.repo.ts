/**
 * 附件元数据仓储。
 *
 * 只保存元数据，文件本体在侧车的上传目录中；`listIds()` 供侧车清理时
 * 保护仍被消息引用的文件。
 */
import type { AttachmentMeta } from '@shared/domain/attachment'
import type { Database } from '../storage/database'

/** 数据库行结构（snake_case）。 */
interface AttachmentRow {
  id: string
  conversation_id: string
  name: string
  mime: string
  size: number
  kind: AttachmentMeta['kind']
  thumbnail: string | null
  warning: string | null
  created_at: string
}

/** 行记录转换为领域对象；空值字段直接省略，保持返回结构简洁。 */
function toMeta(row: AttachmentRow): AttachmentMeta {
  return {
    id: row.id,
    name: row.name,
    mime: row.mime,
    size: row.size,
    kind: row.kind,
    ...(row.thumbnail ? { thumbnailDataUrl: row.thumbnail } : {}),
    ...(row.warning ? { warning: row.warning } : {}),
    createdAt: row.created_at
  }
}

/** 附件元数据的读写。 */
export class AttachmentRepository {
  constructor(private readonly database: Database) {}

  /** 插入或覆盖一条附件记录（同一 ID 重复上传时以最新元数据为准）。 */
  save(conversationId: string, meta: AttachmentMeta): void {
    this.database.db
      .prepare(
        `INSERT OR REPLACE INTO attachments
         (id, conversation_id, name, mime, size, kind, thumbnail, warning, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        meta.id,
        conversationId,
        meta.name,
        meta.mime,
        meta.size,
        meta.kind,
        meta.thumbnailDataUrl ?? null,
        meta.warning ?? null,
        meta.createdAt
      )
  }

  /** 返回本地仍引用的全部附件 ID，用于保护文件不被侧车清理。 */
  listIds(): string[] {
    const rows = this.database.db
      .prepare('SELECT id FROM attachments')
      .all() as unknown as { id: string }[]
    return rows.map((row) => row.id)
  }

  /** 按 ID 读取附件；不存在返回 null。 */
  get(id: string): AttachmentMeta | null {
    const row = this.database.db
      .prepare(
        `SELECT id, conversation_id, name, mime, size, kind, thumbnail, warning, created_at
         FROM attachments WHERE id = ?`
      )
      .get(id) as unknown as AttachmentRow | undefined
    return row ? toMeta(row) : null
  }

  /** 批量读取附件，并按传入 ID 的顺序返回；缺失的 ID 直接跳过。 */
  getMany(ids: string[]): AttachmentMeta[] {
    if (ids.length === 0) return []
    const placeholders = ids.map(() => '?').join(',')
    const rows = this.database.db
      .prepare(
        `SELECT id, conversation_id, name, mime, size, kind, thumbnail, warning, created_at
         FROM attachments WHERE id IN (${placeholders})`
      )
      .all(...ids) as unknown as AttachmentRow[]
    // SQLite 的 IN 不保证顺序，这里用 Map 还原调用方期望的附件顺序。
    const byId = new Map(rows.map((row) => [row.id, toMeta(row)]))
    return ids.flatMap((id) => {
      const meta = byId.get(id)
      return meta ? [meta] : []
    })
  }
}
