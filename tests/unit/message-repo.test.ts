import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { Database } from '../../src/main/storage/database'
import { MessageRepository } from '../../src/main/repositories/message.repo'

const HEADER_SQL = `
  INSERT INTO conversations (id, title, provider_id, model, created_at, updated_at)
  VALUES ('c1', '测试', 'p1', 'm1', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
`

function seed(database: Database): {
  repository: MessageRepository
  user: ReturnType<MessageRepository['create']>
  assistant: ReturnType<MessageRepository['create']>
} {
  database.db.exec(HEADER_SQL)
  const repository = new MessageRepository(database)
  const user = repository.create({ conversationId: 'c1', role: 'user', content: '你好' })
  const assistant = repository.create({
    conversationId: 'c1',
    role: 'assistant',
    content: '旧回答'
  })
  return { repository, user, assistant }
}

describe('MessageRepository feedback', () => {
  it('persists and clears assistant feedback', () => {
    const database = new Database(':memory:')
    const { repository, assistant } = seed(database)

    repository.setFeedback(assistant.id, 'like')
    expect(repository.get(assistant.id)?.feedback).toBe('like')

    repository.setFeedback(assistant.id, 'dislike')
    expect(repository.get(assistant.id)?.feedback).toBe('dislike')

    repository.setFeedback(assistant.id, null)
    expect(repository.get(assistant.id)?.feedback).toBeUndefined()
    database.close()
  })

  it('refuses feedback on user messages and messages still streaming', () => {
    const database = new Database(':memory:')
    const { repository, user } = seed(database)
    const streaming = repository.create({
      conversationId: 'c1',
      role: 'assistant',
      status: 'streaming'
    })

    expect(() => repository.setFeedback(user.id, 'like')).toThrow('无法更新该消息的反馈')
    expect(() => repository.setFeedback(streaming.id, 'like')).toThrow(
      '无法更新该消息的反馈'
    )
    database.close()
  })
})

describe('MessageRepository generation', () => {
  const generation = {
    kind: 'image' as const,
    providerId: 'p1',
    model: 'dall-e-3',
    prompt: '一只猫',
    size: '1024x1024'
  }

  it('persists generation metadata and keeps it out of chat history', () => {
    const database = new Database(':memory:')
    const { repository } = seed(database)
    const created = repository.create({
      conversationId: 'c1',
      role: 'assistant',
      generation
    })

    expect(repository.get(created.id)?.generation).toEqual(generation)
    expect(repository.history('c1').some((item) => item.id === created.id)).toBe(false)
    database.close()
  })

  it('excludes the user prompt that belongs to a generation turn', () => {
    const database = new Database(':memory:')
    const { repository, user, assistant } = seed(database)
    const prompt = repository.create({
      conversationId: 'c1',
      role: 'user',
      content: '画一只猫'
    })
    const generated = repository.create({
      conversationId: 'c1',
      role: 'assistant',
      generation
    })
    repository.finalize(generated.id, { status: 'complete' })
    const followUp = repository.create({
      conversationId: 'c1',
      role: 'user',
      content: '继续聊天'
    })
    const answer = repository.create({
      conversationId: 'c1',
      role: 'assistant',
      content: '好的'
    })
    repository.finalize(answer.id, { status: 'complete' })

    const history = repository.history('c1')

    expect(history.map((item) => item.id)).toEqual([
      user.id,
      assistant.id,
      followUp.id,
      answer.id
    ])
    expect(history.some((item) => item.id === prompt.id)).toBe(false)
    database.close()
  })

  it('writes finalized attachments', () => {
    const database = new Database(':memory:')
    const { repository, assistant } = seed(database)
    const attachment = {
      id: 'a'.repeat(32),
      name: 'generated-image.png',
      mime: 'image/png',
      size: 4,
      kind: 'image' as const,
      createdAt: '2026-01-01T00:00:00.000Z'
    }

    repository.finalize(assistant.id, {
      status: 'complete',
      attachments: [attachment]
    })

    expect(repository.get(assistant.id)?.attachments).toEqual([attachment])
    database.close()
  })

  it('clears attachments and generation when regenerating a chat answer', () => {
    const database = new Database(':memory:')
    const { repository } = seed(database)
    const created = repository.create({
      conversationId: 'c1',
      role: 'assistant',
      generation
    })
    repository.finalize(created.id, {
      status: 'complete',
      attachments: [
        {
          id: 'b'.repeat(32),
          name: 'x.png',
          mime: 'image/png',
          size: 1,
          kind: 'image',
          createdAt: '2026-01-01T00:00:00.000Z'
        }
      ]
    })

    repository.beginRegeneration(created.id)

    const reset = repository.get(created.id)!
    expect(reset.generation).toBeUndefined()
    expect(reset.attachments).toEqual([])
    database.close()
  })

  it('keeps generation metadata when a generation retry resets the row', () => {
    const database = new Database(':memory:')
    const { repository } = seed(database)
    const created = repository.create({
      conversationId: 'c1',
      role: 'assistant',
      generation
    })
    repository.finalize(created.id, { status: 'complete' })

    repository.beginRegeneration(created.id, true)

    expect(repository.get(created.id)?.generation).toEqual(generation)
    database.close()
  })
})

describe('MessageRepository beginRegeneration', () => {
  it('clears the answer in place while preserving identity and ordering fields', () => {
    const database = new Database(':memory:')
    const { repository, assistant } = seed(database)
    repository.setFeedback(assistant.id, 'like')
    repository.finalize(assistant.id, {
      content: '旧回答',
      reasoning: 'reasoning',
      usage: { inputTokens: 1, outputTokens: 2 },
      status: 'complete'
    })
    const before = repository.get(assistant.id)!

    const reset = repository.beginRegeneration(assistant.id)

    expect(reset.id).toBe(before.id)
    expect(reset.createdAt).toBe(before.createdAt)
    expect(reset.role).toBe('assistant')
    expect(reset.status).toBe('streaming')
    expect(reset.content).toBe('')
    expect(reset.feedback).toBeUndefined()
    expect(reset.reasoning).toBeUndefined()
    expect(reset.usage).toBeUndefined()

    const stored = repository.get(assistant.id)!
    expect(stored.content).toBe('')
    expect(stored.feedback).toBeUndefined()
    expect(stored.reasoning).toBeUndefined()
    expect(stored.usage).toBeUndefined()
    database.close()
  })

  it('refuses user messages, already-streaming rows and unknown ids', () => {
    const database = new Database(':memory:')
    const { repository, user, assistant } = seed(database)
    repository.beginRegeneration(assistant.id)

    expect(() => repository.beginRegeneration(assistant.id)).toThrow(
      '无法重新生成该回复'
    )
    expect(() => repository.beginRegeneration(user.id)).toThrow('无法重新生成该回复')
    expect(() => repository.beginRegeneration('missing')).toThrow('无法重新生成该回复')
    database.close()
  })
})

describe('Database schema migration', () => {
  const dirs: string[] = []

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it('adds the feedback column to an existing database without losing rows', () => {
    const dir = mkdtempSync(join(tmpdir(), 'weiagent-db-'))
    dirs.push(dir)
    const file = join(dir, 'old.sqlite')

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
      CREATE TABLE messages (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL DEFAULT '',
        reasoning TEXT,
        attachments TEXT NOT NULL DEFAULT '[]',
        usage TEXT,
        status TEXT NOT NULL DEFAULT 'complete',
        error TEXT,
        created_at TEXT NOT NULL
      );
    `)
    legacy.exec(HEADER_SQL)
    legacy
      .prepare(
        `INSERT INTO messages
         (id, conversation_id, role, content, attachments, status, created_at)
         VALUES ('a1', 'c1', 'assistant', 'legacy answer', '[]', 'complete', '2026-01-01T00:00:05.000Z')`
      )
      .run()
    legacy.close()

    const database = new Database(file)
    try {
      const columns = database.db
        .prepare('PRAGMA table_info(messages)')
        .all() as unknown as Array<{ name: string }>
      expect(columns.some((column) => column.name === 'feedback')).toBe(true)
      expect(columns.some((column) => column.name === 'generation')).toBe(true)

      const repository = new MessageRepository(database)
      const restored = repository.get('a1')
      expect(restored?.content).toBe('legacy answer')
      expect(restored?.feedback).toBeUndefined()

      repository.setFeedback('a1', 'like')
      expect(repository.get('a1')?.feedback).toBe('like')
    } finally {
      database.close()
    }
  })
})
