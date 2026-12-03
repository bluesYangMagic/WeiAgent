import { describe, expect, it, vi } from 'vitest'
import type { Skill } from '@shared/domain/skill'

const skill: Skill = {
  id: 's1',
  name: '代码审查',
  description: '按规范审查',
  instructions: '先看正确性',
  tools: [],
  enabledByDefault: false,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z'
}

async function boot() {
  vi.resetModules()
  let listed: Skill[] = [skill]
  const api = {
    skills: {
      list: vi.fn(async () => listed),
      save: vi.fn(async (input: { name: string; instructions: string }) => {
        const saved = { ...skill, id: 's2', ...input }
        listed = [saved, ...listed]
        return saved
      }),
      remove: vi.fn(async () => {
        listed = []
      }),
      setDefault: vi.fn(async () => skill),
      onChanged: vi.fn(() => () => undefined)
    }
  }
  vi.stubGlobal('window', { api })
  const store = await import('@renderer/store/skills.store')
  const app = await import('@renderer/store/app.store')
  return { store: store.useSkillsStore, app: app.useAppStore, api }
}

describe('skills store', () => {
  it('loads skills', async () => {
    const { store } = await boot()
    await store.getState().load()
    expect(store.getState().skills).toEqual([skill])
    expect(store.getState().loaded).toBe(true)
  })

  it('saves and reloads', async () => {
    const { store, api } = await boot()
    const saved = await store.getState().save({
      name: '新技能',
      instructions: '规则'
    })
    expect(saved?.id).toBe('s2')
    expect(api.skills.save).toHaveBeenCalled()
    expect(store.getState().skills[0]?.name).toBe('新技能')
  })

  it('toggles default optimistically', async () => {
    const { store } = await boot()
    await store.getState().load()
    await store.getState().setDefault('s1', true)
    expect(store.getState().skills[0]?.enabledByDefault).toBe(true)
  })

  it('refreshes and notifies when the AI saves a skill', async () => {
    const { store, app } = await boot()
    store.getState().handleChanged({ skill, source: 'ai' })
    await vi.waitFor(() => {
      expect(store.getState().skills).toEqual([skill])
      expect(app.getState().toast?.message).toContain('AI 已保存技能')
    })
  })

  it('imports sequentially, aggregates failures and refreshes once', async () => {
    const { store, api } = await boot()
    api.skills.list.mockImplementation(async () => [
      { ...skill, id: 's2', name: 'good', instructions: 'a' }
    ])
    api.skills.save.mockImplementation(async (input: { name: string; instructions: string }) => {
      if (input.name === 'bad') throw new Error('同名技能已存在')
      return { ...skill, id: 's2', ...input }
    })

    const progress: Array<[number, number]> = []
    const result = await store.getState().importSkills(
      [
        { name: 'good', instructions: 'a' },
        { name: 'bad', instructions: 'b' }
      ],
      (done, total) => progress.push([done, total])
    )

    expect(result.saved).toBe(1)
    expect(result.failed[0]?.name).toBe('bad')
    expect(progress).toEqual([
      [1, 2],
      [2, 2]
    ])
    expect(api.skills.list).toHaveBeenCalledTimes(1)
    expect(store.getState().skills[0]?.name).toBe('good')
  })

  it('suppresses push reloads during import but keeps the AI toast', async () => {
    const { store, app, api } = await boot()
    let release: () => void = () => undefined
    api.skills.save.mockImplementation(async () => {
      await new Promise<void>((resolve) => {
        release = resolve
      })
      return skill
    })

    const promise = store.getState().importSkills([
      { name: 'pending', instructions: 'x' }
    ])
    await Promise.resolve()
    const before = api.skills.list.mock.calls.length
    store.getState().handleChanged({ skill, source: 'ai' })

    expect(api.skills.list.mock.calls.length).toBe(before)
    expect(app.getState().toast?.message).toContain('AI 已保存技能')

    release()
    await promise
    expect(api.skills.list.mock.calls.length).toBe(before + 1)
  })
})
