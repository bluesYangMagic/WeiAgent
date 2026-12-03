import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { ConversationRepository } from '../../src/main/repositories/conversation.repo'
import { Database } from '../../src/main/storage/database'

let database: Database | null = null

afterEach(() => {
  database?.close()
  database = null
})

function harness() {
  database = new Database(':memory:')
  return new ConversationRepository(database)
}

describe('conversation skill ids', () => {
  it('starts as null and round-trips explicit selections', () => {
    const repo = harness()
    const conversation = repo.create({ providerId: 'p1', model: 'm1' })
    expect(conversation.skillIds).toBeNull()

    const before = repo.get(conversation.id)?.updatedAt
    repo.setSkills(conversation.id, ['a', 'b', 'a'])
    const updated = repo.get(conversation.id)
    expect(updated?.skillIds).toEqual(['a', 'b'])
    // 切换技能不改变侧栏排序。
    expect(updated?.updatedAt).toBe(before)

    repo.setSkills(conversation.id, [])
    expect(repo.get(conversation.id)?.skillIds).toEqual([])

    repo.setSkills(conversation.id, null)
    expect(repo.get(conversation.id)?.skillIds).toBeNull()
  })

  it('treats malformed JSON as null', () => {
    const repo = harness()
    const conversation = repo.create({ providerId: 'p1', model: 'm1' })
    database!.db
      .prepare('UPDATE conversations SET skill_ids = ? WHERE id = ?')
      .run('not-json', conversation.id)
    expect(repo.get(conversation.id)?.skillIds).toBeNull()
  })

  it('adds skill_ids to legacy databases', () => {
    const dir = mkdtempSync(join(tmpdir(), 'weiagent-skill-'))
    const file = join(dir, 'legacy.db')
    const legacy = new DatabaseSync(file)
    legacy.exec(`
      CREATE TABLE conversations (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        model TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO conversations
      VALUES ('c1', '旧会话', 'p1', 'm1', '2026-01-01', '2026-01-01');
    `)
    legacy.close()

    database = new Database(file)
    const repo = new ConversationRepository(database)
    const columns = database.db
      .prepare('PRAGMA table_info(conversations)')
      .all() as unknown as Array<{ name: string }>
    expect(columns.some((column) => column.name === 'skill_ids')).toBe(true)
    expect(repo.get('c1')?.skillIds).toBeNull()

    database.close()
    database = null
    rmSync(dir, { recursive: true, force: true })
  })
})
