/**
 * 本地 SQLite 存储层。
 *
 * 使用 Node 内置的 `node:sqlite` 同步 API；数据库文件位于 Electron userData 目录。
 * 负责建表、轻量迁移（补列）、以及启动时修复上次异常退出遗留的流式状态。
 */
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/**
 * 基础表结构。
 *
 * 四张表：会话、消息、附件元数据、键值格式的设置。消息与附件都通过
 * `conversation_id` 关联会话；JSON 字段（attachments/usage/error/generation）
 * 以文本存储，由仓储层负责序列化。
 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  model TEXT NOT NULL,
  skill_ids TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL DEFAULT '',
  reasoning TEXT,
  attachments TEXT NOT NULL DEFAULT '[]',
  usage TEXT,
  status TEXT NOT NULL DEFAULT 'complete',
  error TEXT,
  feedback TEXT,
  generation TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_messages_conversation
  ON messages(conversation_id, created_at);

CREATE TABLE IF NOT EXISTS attachments (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  name TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  kind TEXT NOT NULL,
  thumbnail TEXT,
  warning TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_attachments_conversation
  ON attachments(conversation_id);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- 设计与编码工作台：画布文档、对话记录与工作区资产。
CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  canvas TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  root_path TEXT,
  provider_id TEXT,
  model TEXT,
  mode TEXT NOT NULL DEFAULT 'auto',
  code_mode TEXT NOT NULL DEFAULT 'auto',
  kind TEXT NOT NULL DEFAULT 'canvas',
  skill_ids TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS workspace_messages (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL DEFAULT '',
  tools TEXT,
  mode TEXT,
  reference_asset_id TEXT,
  attachment_ids TEXT,
  scope TEXT NOT NULL DEFAULT 'canvas',
  plan TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_workspace_messages
  ON workspace_messages(workspace_id, created_at);

CREATE TABLE IF NOT EXISTS workspace_assets (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  meta TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_workspace_assets
  ON workspace_assets(workspace_id);

-- AI 技能：可复用的系统指令 + 工具开关。
CREATE TABLE IF NOT EXISTS skills (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  instructions TEXT NOT NULL,
  tools TEXT NOT NULL DEFAULT '[]',
  enabled_by_default INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_skills_name ON skills(name);
CREATE INDEX IF NOT EXISTS idx_skills_updated ON skills(updated_at);
`

/** 数据库连接与迁移入口。 */
export class Database {
  /** 底层同步连接；仓储层直接使用它准备语句。 */
  readonly db: DatabaseSync

  constructor(readonly filePath: string) {
    // 首次启动时 userData 目录可能尚不存在。
    mkdirSync(dirname(filePath), { recursive: true })
    this.db = new DatabaseSync(filePath)
    // WAL 提升并发读性能；外键约束用于会话删除时级联清理消息。
    this.db.exec('PRAGMA journal_mode = WAL;')
    this.db.exec('PRAGMA foreign_keys = ON;')
    this.db.exec(SCHEMA)
    // 旧版本数据库通过补列升级，避免要求用户重建数据。
    this.ensureColumn('messages', 'feedback', 'TEXT')
    this.ensureColumn('messages', 'generation', 'TEXT')
    // 预处理警告必须跨重启保留，否则上传响应一过就丢失。
    this.ensureColumn('attachments', 'warning', 'TEXT')
    // 工作台模式：旧库补列后统一按 auto 处理。
    this.ensureColumn('workspaces', 'mode', "TEXT NOT NULL DEFAULT 'auto'")
    // 代码助手的独立模式；旧库默认 auto。
    this.ensureColumn('workspaces', 'code_mode', "TEXT NOT NULL DEFAULT 'auto'")
    // 工作区类型；旧库全部归为画布工作区。
    this.ensureColumn('workspaces', 'kind', "TEXT NOT NULL DEFAULT 'canvas'")
    // 工作区启用的技能：NULL = 未显式选择（使用默认启用技能）。
    this.ensureColumn('workspaces', 'skill_ids', 'TEXT')
    this.ensureColumn('workspace_messages', 'mode', 'TEXT')
    // 计划模式下生成的代码改造计划书。
    this.ensureColumn('workspace_messages', 'plan', 'TEXT')
    // 工作台参考图：挂在用户消息上，执行计划时也能找回。
    this.ensureColumn('workspace_messages', 'reference_asset_id', 'TEXT')
    // 工作台普通图片附件：持久化后刷新历史仍能展示缩略图并参与多模态。
    this.ensureColumn('workspace_messages', 'attachment_ids', 'TEXT')
    // 消息作用域：画布对话 / 代码对话。必须在补列之后建索引。
    this.ensureColumn(
      'workspace_messages',
      'scope',
      "TEXT NOT NULL DEFAULT 'canvas'"
    )
    this.db.exec(
      'CREATE INDEX IF NOT EXISTS idx_workspace_messages_scope ON workspace_messages(workspace_id, scope, created_at)'
    )
    // 旧库把画布+代码合并在一行；有代码数据的行拆成独立代码工作区。
    this.migrateWorkspaceKinds()
    this.db.exec(
      'CREATE INDEX IF NOT EXISTS idx_workspaces_kind_updated ON workspaces(kind, updated_at)'
    )
    // 会话启用的技能：NULL = 未显式选择（使用默认启用技能）。
    this.ensureColumn('conversations', 'skill_ids', 'TEXT')
    // 上一个进程可能中途退出，启动时不可能仍有流在运行；把这些占位消息
    // 标为 cancelled，而不是永远显示“流式输出中”。
    this.db.exec("UPDATE messages SET status = 'cancelled' WHERE status = 'streaming'")
  }

  /**
   * 旧库把画布与代码合并在同一行；有代码根目录或代码消息时拆出独立代码工作区。
   *
   * 迁移后 canvas 行不再有 root_path/code 消息，因此重复执行是无操作。
   */
  private migrateWorkspaceKinds(): void {
    interface OldWorkspace {
      id: string
      title: string
      root_path: string | null
      provider_id: string | null
      model: string | null
      code_mode: string | null
      skill_ids: string | null
      created_at: string
      updated_at: string
    }
    const rows = this.db
      .prepare(
        `SELECT w.id, w.title, w.root_path, w.provider_id, w.model,
                w.code_mode, w.skill_ids, w.created_at, w.updated_at
           FROM workspaces w
          WHERE w.kind = 'canvas'
            AND (COALESCE(w.root_path, '') <> ''
                 OR EXISTS (
                   SELECT 1 FROM workspace_messages m
                    WHERE m.workspace_id = w.id AND m.scope = 'code'
                 ))`
      )
      .all() as unknown as OldWorkspace[]
    if (rows.length === 0) return

    const insert = this.db.prepare(
      `INSERT INTO workspaces
         (id, title, canvas, revision, root_path, provider_id, model, mode,
          code_mode, kind, skill_ids, created_at, updated_at)
       VALUES (?, ?, '{}', 0, ?, ?, ?, 'auto', ?, 'code', ?, ?, ?)`
    )
    const moveMessages = this.db.prepare(
      `UPDATE workspace_messages SET workspace_id = ? WHERE workspace_id = ? AND scope = 'code'`
    )
    const clearSource = this.db.prepare(
      `UPDATE workspaces SET root_path = NULL, code_mode = 'auto' WHERE id = ?`
    )

    this.db.exec('BEGIN IMMEDIATE')
    try {
      for (const row of rows) {
        const id = randomUUID()
        insert.run(
          id,
          `${row.title}（代码）`,
          row.root_path,
          row.provider_id,
          row.model,
          row.code_mode ?? 'auto',
          row.skill_ids,
          row.created_at,
          row.updated_at
        )
        moveMessages.run(id, row.id)
        clearSource.run(row.id)
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  /** 若表缺少指定列则补上；`CREATE TABLE IF NOT EXISTS` 不会修改已存在的表。 */
  private ensureColumn(table: string, column: string, type: string): void {
    const columns = this.db.prepare(`PRAGMA table_info(${table})`).all() as unknown as Array<{
      name: string
    }>
    if (columns.some((entry) => entry.name === column)) return
    this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`)
  }

  /** 关闭连接；退出流程中调用。 */
  close(): void {
    this.db.close()
  }
}
