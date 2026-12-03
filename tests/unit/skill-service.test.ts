import { afterEach, describe, expect, it, vi } from 'vitest'
import { SkillError } from '@shared/domain/skill'
import { SkillRepository } from '../../src/main/repositories/skill.repo'
import { SkillService, MAX_SKILLS } from '../../src/main/services/skill.service'
import { Database } from '../../src/main/storage/database'

let database: Database | null = null

afterEach(() => {
  database?.close()
  database = null
})

function harness(broadcast?: (push: unknown) => void) {
  database = new Database(':memory:')
  const repo = new SkillRepository(database)
  const service = new SkillService(repo, broadcast as never)
  return { repo, service }
}

describe('SkillService', () => {
  it('creates, normalizes and lists skills', () => {
    const { service } = harness()
    const created = service.save({
      name: '  代码审查  ',
      description: '  按规范 ',
      instructions: '  先看正确性  ',
      tools: ['image', 'image', 'bogus' as never],
      enabledByDefault: true
    })
    expect(created).toMatchObject({
      name: '代码审查',
      description: '按规范',
      instructions: '先看正确性',
      tools: ['image'],
      enabledByDefault: true
    })
    expect(service.list().map((skill) => skill.id)).toEqual([created.id])
  })

  it('updates by id without creating a duplicate', () => {
    const { service } = harness()
    const created = service.save({ name: 'A', instructions: '旧' })
    const updated = service.save({
      id: created.id,
      name: 'A2',
      instructions: '新',
      tools: ['vision']
    })
    expect(updated.id).toBe(created.id)
    expect(updated.instructions).toBe('新')
    expect(updated.tools).toEqual(['vision'])
    expect(service.list().length).toBe(1)
  })

  it('rejects duplicate names and reports the existing id', () => {
    const { service } = harness()
    const existing = service.save({ name: '同名', instructions: '规则' })
    try {
      service.save({ name: '同名', instructions: '另一套规则' })
      throw new Error('should have thrown')
    } catch (error) {
      expect(error).toBeInstanceOf(SkillError)
      expect((error as SkillError).code).toBe('skill_name_exists')
      expect((error as SkillError).existingId).toBe(existing.id)
    }
  })

  it('enforces the skill limit', () => {
    const { service } = harness()
    for (let index = 0; index < MAX_SKILLS; index += 1) {
      service.save({ name: `技能${index}`, instructions: '规则' })
    }
    expect(() => service.save({ name: '溢出', instructions: '规则' })).toThrow(
      /上限/
    )
  })

  it('toggles default-enabled and resolves active skills', () => {
    const { service } = harness()
    const a = service.save({
      name: 'A',
      instructions: 'a',
      enabledByDefault: true
    })
    const b = service.save({ name: 'B', instructions: 'b' })

    expect(service.resolveActive(null).map((skill) => skill.id)).toEqual([a.id])
    expect(service.resolveActive([])).toEqual([])
    expect(service.resolveActive(['missing', b.id]).map((skill) => skill.id)).toEqual([
      b.id
    ])

    const disabled = service.setDefault(a.id, false)
    expect(disabled.enabledByDefault).toBe(false)
    expect(service.resolveActive(null)).toEqual([])
  })

  it('broadcasts changes with their source', () => {
    const broadcast = vi.fn()
    const { service } = harness(broadcast)
    const created = service.save({ name: 'AI 技能', instructions: '规则' }, 'ai')
    expect(broadcast).toHaveBeenCalledWith({ skill: created, source: 'ai' })
  })

  it('removes skills', () => {
    const { service } = harness()
    const created = service.save({ name: '临时', instructions: '规则' })
    service.remove(created.id)
    expect(service.list()).toEqual([])
  })

  it('tolerates malformed tools JSON', () => {
    const { repo } = harness()
    const stamp = new Date().toISOString()
    database!.db
      .prepare(
        `INSERT INTO skills
         (id, name, description, instructions, tools, enabled_by_default, created_at, updated_at)
         VALUES ('bad', '损坏', '', '规则', 'not-json', 0, ?, ?)`
      )
      .run(stamp, stamp)
    expect(repo.get('bad')?.tools).toEqual([])
  })
})
