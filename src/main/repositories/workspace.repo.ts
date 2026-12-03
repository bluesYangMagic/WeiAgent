/**
 * 工作区仓储。
 *
 * 画布文档以 JSON 文本存储；保存使用 `revision` 做乐观锁，避免渲染层的
 * 防抖自动保存覆盖主进程里 AI 刚写入的版本。
 */
import { randomUUID } from 'node:crypto'
import type { CanvasDocument } from '@shared/domain/canvas'
import { createCanvasDocument, tryParseCanvasDocument } from '@shared/domain/canvas'
import type {
  CodePlan,
  WorkspaceKind,
  WorkspaceMessage,
  WorkspaceMode,
  WorkspaceRecord,
  WorkspaceScope,
  WorkspaceSummary,
  WorkspaceToolRun
} from '@shared/domain/workspace'
import type { Database } from '../storage/database'

/** 工作区资产元数据（只用于媒体协议与清理保护）。 */
export interface WorkspaceAssetMeta {
  id: string
  name: string
  mime: string
  size: number
  kind: string
  createdAt: string
}

interface WorkspaceRow {
  id: string
  title: string
  canvas: string
  revision: number
  root_path: string | null
  provider_id: string | null
  model: string | null
  mode: string | null
  code_mode: string | null
  kind: string | null
  skill_ids: string | null
  created_at: string
  updated_at: string
}

interface MessageRow {
  id: string
  workspace_id: string
  role: string
  content: string
  tools: string | null
  mode: string | null
  reference_asset_id: string | null
  attachment_ids: string | null
  scope: string | null
  plan: string | null
  created_at: string
}

interface AssetRow {
  id: string
  meta: string
}

/** 容错解析 JSON 列。 */
function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

/** 解析计划列；结构不合法时返回 undefined。 */
function parsePlan(raw: string | null): CodePlan | undefined {
  if (!raw) return undefined
  try {
    const parsed = JSON.parse(raw) as CodePlan
    if (!parsed || !Array.isArray(parsed.steps)) return undefined
    return parsed
  } catch {
    return undefined
  }
}

/** 解析技能列：无效或非数组一律回落为 null（使用默认启用技能）。 */
function parseSkillIds(raw: string | null): string[] | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return null
    return parsed.filter((item): item is string => typeof item === 'string')
  } catch {
    return null
  }
}

function now(): string {
  return new Date().toISOString()
}

function toKind(value: string | null | undefined): WorkspaceKind {
  return value === 'code' ? 'code' : 'canvas'
}

function toSummary(row: WorkspaceRow): WorkspaceSummary {
  return {
    id: row.id,
    title: row.title,
    kind: toKind(row.kind),
    updatedAt: row.updated_at
  }
}

/** 旧库的 NULL 与其他意外值统一按 auto 处理。 */
function toMode(value: string | null | undefined): WorkspaceMode {
  return value === 'plan' ? 'plan' : 'auto'
}

function toRecord(row: WorkspaceRow): WorkspaceRecord {
  const parsed = tryParseCanvasDocument(parseJson<unknown>(row.canvas, null))
  const canvas = parsed ?? createCanvasDocument()
  // 旧版本的空白画布默认深色；读取时规范化为白底，不影响已有设计。
  const normalized =
    canvas.rootOrder.length === 0 &&
    (canvas.meta.background.toLowerCase() === '#181818' ||
      canvas.meta.background.toLowerCase() === '#101418')
      ? { ...canvas, meta: { ...canvas.meta, background: '#ffffff' } }
      : canvas
  return {
    id: row.id,
    title: row.title,
    kind: toKind(row.kind),
    updatedAt: row.updated_at,
    canvas: normalized,
    revision: row.revision,
    rootPath: row.root_path,
    providerId: row.provider_id,
    model: row.model,
    mode: toMode(row.mode),
    codeMode: toMode(row.code_mode),
    skillIds: parseSkillIds(row.skill_ids),
    createdAt: row.created_at
  }
}

function toMessage(row: MessageRow): WorkspaceMessage {
  const attachmentIds = row.attachment_ids
    ? parseJson<string[]>(row.attachment_ids, [])
    : []
  const plan = row.plan ? parsePlan(row.plan) : undefined
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    role: row.role === 'assistant' ? 'assistant' : 'user',
    content: row.content,
    ...(row.tools ? { tools: parseJson<WorkspaceToolRun[]>(row.tools, []) } : {}),
    ...(row.mode ? { mode: toMode(row.mode) } : {}),
    ...(row.reference_asset_id
      ? { referenceAssetId: row.reference_asset_id }
      : {}),
    ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
    scope: row.scope === 'code' ? 'code' : 'canvas',
    ...(plan ? { plan } : {}),
    createdAt: row.created_at
  }
}

/** 工作区、消息与资产的读写入口。 */
export class WorkspaceRepository {
  constructor(private readonly database: Database) {}

  /** 按更新时间倒序列出工作区；可按类型过滤。 */
  list(kind?: WorkspaceKind): WorkspaceSummary[] {
    const rows = kind
      ? (this.database.db
          .prepare('SELECT * FROM workspaces WHERE kind = ? ORDER BY updated_at DESC')
          .all(kind) as unknown as WorkspaceRow[])
      : (this.database.db
          .prepare('SELECT * FROM workspaces ORDER BY updated_at DESC')
          .all() as unknown as WorkspaceRow[])
    return rows.map(toSummary)
  }

  /** 读取完整工作区；不存在返回 null。 */
  get(id: string): WorkspaceRecord | null {
    const row = this.database.db
      .prepare('SELECT * FROM workspaces WHERE id = ?')
      .get(id) as WorkspaceRow | undefined
    return row ? toRecord(row) : null
  }

  /** 创建工作区。 */
  create(
    title: string,
    canvas: CanvasDocument,
    providerId: string | null = null,
    model: string | null = null,
    kind: WorkspaceKind = 'canvas'
  ): WorkspaceRecord {
    const id = randomUUID()
    const stamp = now()
    this.database.db
      .prepare(
        `INSERT INTO workspaces
         (id, title, canvas, revision, root_path, provider_id, model, kind, created_at, updated_at)
         VALUES (?, ?, ?, 0, NULL, ?, ?, ?, ?, ?)`
      )
      .run(id, title, JSON.stringify(canvas), providerId, model, kind, stamp, stamp)
    return this.get(id)!
  }

  /** 重命名。 */
  rename(id: string, title: string): void {
    this.database.db
      .prepare('UPDATE workspaces SET title = ?, updated_at = ? WHERE id = ?')
      .run(title, now(), id)
  }

  /** 删除工作区（消息与资产随外键级联清理）。 */
  delete(id: string): void {
    this.database.db.prepare('DELETE FROM workspaces WHERE id = ?').run(id)
  }

  /**
   * 以乐观锁保存画布。
   *
   * 返回 `ok=false` 时调用方应重新读取最新文档，而不是覆盖。
   */
  saveCanvas(
    id: string,
    canvas: CanvasDocument,
    baseRevision: number
  ): { ok: boolean; revision: number } {
    const result = this.database.db
      .prepare(
        `UPDATE workspaces
         SET canvas = ?, revision = revision + 1, updated_at = ?
         WHERE id = ? AND revision = ?`
      )
      .run(JSON.stringify(canvas), now(), id, baseRevision)
    if (Number(result.changes) === 0) {
      const row = this.database.db
        .prepare('SELECT revision FROM workspaces WHERE id = ?')
        .get(id) as { revision: number } | undefined
      return { ok: false, revision: row?.revision ?? baseRevision }
    }
    return { ok: true, revision: baseRevision + 1 }
  }

  /** 设置代码工作区根目录。 */
  setRootPath(id: string, rootPath: string | null): void {
    this.database.db
      .prepare('UPDATE workspaces SET root_path = ?, updated_at = ? WHERE id = ?')
      .run(rootPath, now(), id)
  }

  /** 设置工作区使用的供应商与模型。 */
  setModel(id: string, providerId: string | null, model: string | null): void {
    this.database.db
      .prepare(
        'UPDATE workspaces SET provider_id = ?, model = ?, updated_at = ? WHERE id = ?'
      )
      .run(providerId, model, now(), id)
  }

  /** 设置对话模式（plan / auto）。 */
  setMode(id: string, mode: WorkspaceMode): void {
    this.database.db
      .prepare('UPDATE workspaces SET mode = ?, updated_at = ? WHERE id = ?')
      .run(mode, now(), id)
  }

  /** 设置代码助手的独立模式。 */
  setCodeMode(id: string, mode: WorkspaceMode): void {
    this.database.db
      .prepare(
        'UPDATE workspaces SET code_mode = ?, updated_at = ? WHERE id = ?'
      )
      .run(mode, now(), id)
  }

  /**
   * 设置工作区显式启用的技能；`null` 表示恢复默认。
   * 不刷新 `updated_at`，避免切换技能改变工作区列表排序。
   */
  setSkills(id: string, skillIds: string[] | null): void {
    const value =
      skillIds === null
        ? null
        : JSON.stringify([
            ...new Set(skillIds.filter((item) => typeof item === 'string'))
          ])
    this.database.db
      .prepare('UPDATE workspaces SET skill_ids = ? WHERE id = ?')
      .run(value, id)
  }

  /** 读取指定作用域的对话；默认画布对话。 */
  listMessages(
    workspaceId: string,
    scope: WorkspaceScope = 'canvas'
  ): WorkspaceMessage[] {
    const rows = this.database.db
      .prepare(
        'SELECT * FROM workspace_messages WHERE workspace_id = ? AND scope = ? ORDER BY created_at ASC, rowid ASC'
      )
      .all(workspaceId, scope) as unknown as MessageRow[]
    return rows.map(toMessage)
  }

  /** 追加一条对话消息。 */
  addMessage(
    workspaceId: string,
    role: 'user' | 'assistant',
    content: string,
    tools?: WorkspaceToolRun[],
    mode?: WorkspaceMode,
    referenceAssetId?: string,
    attachmentIds?: string[],
    scope?: WorkspaceScope,
    plan?: CodePlan
  ): WorkspaceMessage {
    const id = randomUUID()
    const stamp = now()
    const attachments =
      attachmentIds && attachmentIds.length > 0 ? attachmentIds : undefined
    const messageScope: WorkspaceScope = scope === 'code' ? 'code' : 'canvas'
    this.database.db
      .prepare(
        `INSERT INTO workspace_messages
         (id, workspace_id, role, content, tools, mode, reference_asset_id, attachment_ids, scope, plan, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        workspaceId,
        role,
        content,
        tools ? JSON.stringify(tools) : null,
        mode ?? null,
        referenceAssetId ?? null,
        attachments ? JSON.stringify(attachments) : null,
        messageScope,
        plan ? JSON.stringify(plan) : null,
        stamp
      )
    return {
      id,
      workspaceId,
      role,
      content,
      ...(tools ? { tools } : {}),
      ...(mode ? { mode } : {}),
      ...(referenceAssetId ? { referenceAssetId } : {}),
      ...(attachments ? { attachmentIds: attachments } : {}),
      scope: messageScope,
      ...(plan ? { plan } : {}),
      createdAt: stamp
    }
  }

  /** 登记工作区资产（供媒体协议与孤儿清理使用）。 */
  saveAsset(workspaceId: string, meta: WorkspaceAssetMeta): void {
    this.database.db
      .prepare(
        `INSERT OR REPLACE INTO workspace_assets (id, workspace_id, meta, created_at)
         VALUES (?, ?, ?, ?)`
      )
      .run(meta.id, workspaceId, JSON.stringify(meta), meta.createdAt)
  }

  /** 某工作区的资产列表。 */
  listAssets(workspaceId: string): WorkspaceAssetMeta[] {
    const rows = this.database.db
      .prepare('SELECT id, meta FROM workspace_assets WHERE workspace_id = ?')
      .all(workspaceId) as unknown as AssetRow[]
    return rows.map((row) => parseJson<WorkspaceAssetMeta>(row.meta, {
      id: row.id,
      name: row.id,
      mime: 'image/png',
      size: 0,
      kind: 'image',
      createdAt: ''
    }))
  }

  /** 全部工作区资产 ID；合并进孤儿清理的 keep 列表。 */
  listAssetIds(): string[] {
    const rows = this.database.db
      .prepare('SELECT id FROM workspace_assets')
      .all() as unknown as { id: string }[]
    return rows.map((row) => row.id)
  }

  /** 媒体协议用：资产是否已登记。 */
  hasAsset(id: string): boolean {
    const row = this.database.db
      .prepare('SELECT 1 AS present FROM workspace_assets WHERE id = ?')
      .get(id) as { present: number } | undefined
    return Boolean(row)
  }

  /** 资产是否属于指定工作区（参考图不能跨工作区引用）。 */
  hasAssetForWorkspace(workspaceId: string, id: string): boolean {
    const row = this.database.db
      .prepare(
        'SELECT 1 AS present FROM workspace_assets WHERE id = ? AND workspace_id = ?'
      )
      .get(id, workspaceId) as { present: number } | undefined
    return Boolean(row)
  }
}
