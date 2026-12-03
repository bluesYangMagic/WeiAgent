import { describe, expect, it } from 'vitest'
import { Database } from '../../src/main/storage/database'
import { SettingsRepository } from '../../src/main/repositories/settings.repo'

function seedUiScale(database: Database, value: unknown): void {
  database.db
    .prepare(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
    )
    .run('uiScale', JSON.stringify(value))
}

describe('SettingsRepository uiScale', () => {
  it('defaults to 100% when no value is stored', () => {
    const database = new Database(':memory:')
    const repository = new SettingsRepository(database)

    expect(repository.get().uiScale).toBe(1)
    database.close()
  })

  it('clamps out-of-range stored values', () => {
    const database = new Database(':memory:')
    const repository = new SettingsRepository(database)

    seedUiScale(database, 3)
    expect(repository.get().uiScale).toBe(1.5)

    seedUiScale(database, 0.5)
    expect(repository.get().uiScale).toBe(0.75)

    seedUiScale(database, 1.2)
    expect(repository.get().uiScale).toBe(1.2)
    database.close()
  })

  it('falls back to 100% for malformed stored values', () => {
    const database = new Database(':memory:')
    const repository = new SettingsRepository(database)

    seedUiScale(database, '1.2')
    expect(repository.get().uiScale).toBe(1)

    seedUiScale(database, null)
    expect(repository.get().uiScale).toBe(1)
    database.close()
  })
})

describe('SettingsRepository image tool', () => {
  it('defaults to disabled and persists a configured pair', () => {
    const database = new Database(':memory:')
    const repository = new SettingsRepository(database)

    expect(repository.get().imageToolProviderId).toBeNull()
    expect(repository.get().imageToolModel).toBeNull()

    repository.set({ imageToolProviderId: 'openai', imageToolModel: 'gpt-image-1' })
    expect(repository.get().imageToolProviderId).toBe('openai')
    expect(repository.get().imageToolModel).toBe('gpt-image-1')

    database.close()
  })
})

describe('SettingsRepository vision tool', () => {
  it('defaults to disabled and persists a configured pair', () => {
    const database = new Database(':memory:')
    const repository = new SettingsRepository(database)

    expect(repository.get().visionToolProviderId).toBeNull()
    expect(repository.get().visionToolModel).toBeNull()

    repository.set({ visionToolProviderId: 'openai', visionToolModel: 'gpt-4o' })
    expect(repository.get().visionToolProviderId).toBe('openai')
    expect(repository.get().visionToolModel).toBe('gpt-4o')

    database.close()
  })
})
