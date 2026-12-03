import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import type { AttachmentMeta } from '@shared/domain/attachment'
import { Database } from '../../src/main/storage/database'
import { AttachmentRepository } from '../../src/main/repositories/attachment.repo'

const ID = 'a'.repeat(32)

const HEADER_SQL = `
  INSERT INTO conversations (id, title, provider_id, model, created_at, updated_at)
  VALUES ('c1', '测试', 'p1', 'm1', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
`

function attachment(overrides: Partial<AttachmentMeta> = {}): AttachmentMeta {
  return {
    id: ID,
    name: 'clip.mp4',
    mime: 'video/mp4',
    size: 12,
    kind: 'video',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides
  }
}

describe('AttachmentRepository', () => {
  it('round-trips preprocessing warnings through save and reads', () => {
    const database = new Database(':memory:')
    database.db.exec(HEADER_SQL)
    const repository = new AttachmentRepository(database)
    const meta = attachment({ warning: '未找到 ffmpeg，无法抽帧' })

    repository.save('c1', meta)

    expect(repository.get(ID)).toEqual(meta)
    expect(repository.getMany([ID])).toEqual([meta])
    database.close()
  })

  it('omits a missing warning rather than storing null', () => {
    const database = new Database(':memory:')
    database.db.exec(HEADER_SQL)
    const repository = new AttachmentRepository(database)

    repository.save('c1', attachment())

    expect(repository.get(ID)?.warning).toBeUndefined()
    database.close()
  })

  it('adds the warning column to an existing attachments table', () => {
    const dir = mkdtempSync(join(tmpdir(), 'weiagent-attachments-'))
    const file = join(dir, 'old.sqlite')
    try {
      const legacy = new DatabaseSync(file)
      legacy.exec(`
        CREATE TABLE attachments (
          id TEXT PRIMARY KEY,
          conversation_id TEXT NOT NULL,
          name TEXT NOT NULL,
          mime TEXT NOT NULL,
          size INTEGER NOT NULL,
          kind TEXT NOT NULL,
          thumbnail TEXT,
          created_at TEXT NOT NULL
        );
      `)
      legacy
        .prepare(
          `INSERT INTO attachments
           (id, conversation_id, name, mime, size, kind, thumbnail, created_at)
           VALUES (?, 'c1', 'old.pdf', 'application/pdf', 1, 'document', NULL, '2026-01-01T00:00:00.000Z')`
        )
        .run(ID)
      legacy.close()

      const database = new Database(file)
      try {
        const columns = database.db
          .prepare('PRAGMA table_info(attachments)')
          .all() as unknown as Array<{ name: string }>
        expect(columns.some((column) => column.name === 'warning')).toBe(true)

        const repository = new AttachmentRepository(database)
        const restored = repository.get(ID)
        expect(restored?.name).toBe('old.pdf')
        expect(restored?.warning).toBeUndefined()
      } finally {
        database.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
