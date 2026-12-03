/**
 * AI 技能仓储。
 *
 * 技能体（instructions）可能很长，单独建表而不是塞进设置 JSON；
 * `tools` 以 JSON 数组存储，读取时做白名单过滤与容错。
 */
import { randomUUID } from 'node:crypto'
import type { Skill, SkillTool } from '@shared/domain/skill'
import { SKILL_TOOLS } from '@shared/domain/skill'
import type { Database } from '../storage/database'

interface SkillRow {
  id: string
  name: string
  description: string
  instructions: string
  tools: string
  enabled_by_default: number
  created_at: string
  updated_at: string
}

/** 持久化输入；由 SkillService 完成校验与规范化。 */
export interface SkillWriteInput {
  name: string
  description: string
  instructions: string
  tools: SkillTool[]
  enabledByDefault: boolean
}

function parseTools(raw: string | null | undefined): SkillTool[] {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    const result: SkillTool[] = []
    for (const item of parsed) {
      if (
        typeof item === 'string' &&
        (SKILL_TOOLS as readonly string[]).includes(item) &&
        !result.includes(item as SkillTool)
      ) {
        result.push(item as SkillTool)
      }
    }
    return result
  } catch {
    return []
  }
}

function toSkill(row: SkillRow): Skill {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    instructions: row.instructions,
    tools: parseTools(row.tools),
    enabledByDefault: Boolean(row.enabled_by_default),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

function now(): string {
  return new Date().toISOString()
}

/** 技能 CRUD。 */
export class SkillRepository {
  constructor(private readonly database: Database) {}

  /** 最近更新的排在前面。 */
  list(): Skill[] {
    const rows = this.database.db
      .prepare('SELECT * FROM skills ORDER BY updated_at DESC')
      .all() as unknown as SkillRow[]
    return rows.map(toSkill)
  }

  get(id: string): Skill | null {
    const row = this.database.db
      .prepare('SELECT * FROM skills WHERE id = ?')
      .get(id) as unknown as SkillRow | undefined
    return row ? toSkill(row) : null
  }

  findByName(name: string): Skill | null {
    const row = this.database.db
      .prepare('SELECT * FROM skills WHERE name = ?')
      .get(name) as unknown as SkillRow | undefined
    return row ? toSkill(row) : null
  }

  count(): number {
    const row = this.database.db
      .prepare('SELECT COUNT(*) AS total FROM skills')
      .get() as { total: number } | undefined
    return Number(row?.total ?? 0)
  }

  /** 默认启用的技能（新会话/未显式选择时使用）。 */
  listDefaults(): Skill[] {
    const rows = this.database.db
      .prepare(
        'SELECT * FROM skills WHERE enabled_by_default = 1 ORDER BY updated_at DESC'
      )
      .all() as unknown as SkillRow[]
    return rows.map(toSkill)
  }

  create(input: SkillWriteInput): Skill {
    const id = randomUUID()
    const stamp = now()
    this.database.db
      .prepare(
        `INSERT INTO skills
         (id, name, description, instructions, tools, enabled_by_default, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.name,
        input.description,
        input.instructions,
        JSON.stringify(input.tools),
        input.enabledByDefault ? 1 : 0,
        stamp,
        stamp
      )
    return this.get(id)!
  }

  update(id: string, input: SkillWriteInput): Skill | null {
    const result = this.database.db
      .prepare(
        `UPDATE skills
         SET name = ?, description = ?, instructions = ?, tools = ?,
             enabled_by_default = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        input.name,
        input.description,
        input.instructions,
        JSON.stringify(input.tools),
        input.enabledByDefault ? 1 : 0,
        now(),
        id
      )
    if (Number(result.changes) === 0) return null
    return this.get(id)
  }

  delete(id: string): void {
    this.database.db.prepare('DELETE FROM skills WHERE id = ?').run(id)
  }

  setDefault(id: string, enabled: boolean): Skill | null {
    const result = this.database.db
      .prepare(
        'UPDATE skills SET enabled_by_default = ?, updated_at = ? WHERE id = ?'
      )
      .run(enabled ? 1 : 0, now(), id)
    if (Number(result.changes) === 0) return null
    return this.get(id)
  }
}
