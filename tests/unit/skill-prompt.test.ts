import { describe, expect, it } from 'vitest'
import type { Skill } from '@shared/domain/skill'
import {
  composeSkillCatalog,
  composeSkillPrompt,
  extractSkillDraft,
  shouldWriteSkill
} from '@shared/lib/skill-prompt'

function skill(overrides: Partial<Skill> = {}): Skill {
  return {
    id: 's1',
    name: '代码审查',
    description: '按团队规范审查代码',
    instructions: '先看正确性，再看可读性。',
    tools: [],
    enabledByDefault: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides
  }
}

describe('composeSkillCatalog', () => {
  it('lists id, name and description', () => {
    const text = composeSkillCatalog([skill(), skill({ id: 's2', name: '文案', description: '' })])
    expect(text).toContain('- s1 代码审查 — 按团队规范审查代码')
    expect(text).toContain('- s2 文案')
  })

  it('respects the budget and item cap', () => {
    const many = Array.from({ length: 40 }, (_, index) =>
      skill({ id: `s${index}`, name: `技能${index}`, description: 'x'.repeat(100) })
    )
    const text = composeSkillCatalog(many, 300)
    expect(text.length).toBeLessThanOrEqual(300)
    expect(text.split('\n').length).toBeLessThanOrEqual(30)
  })
})

describe('composeSkillPrompt', () => {
  it('formats active skills and reports used ids', () => {
    const result = composeSkillPrompt([skill()], 1000)
    expect(result.usedSkillIds).toEqual(['s1'])
    expect(result.truncated).toBe(false)
    expect(result.text).toContain('【已启用技能】')
    expect(result.text).toContain('## 技能：代码审查（id: s1）')
    expect(result.text).toContain('先看正确性')
  })

  it('stops at the budget and notes truncation', () => {
    const result = composeSkillPrompt(
      [
        skill({ id: 'a', name: 'A', instructions: 'x'.repeat(300) }),
        skill({ id: 'b', name: 'B', instructions: 'y'.repeat(300) })
      ],
      600
    )
    expect(result.usedSkillIds).toEqual(['a'])
    expect(result.truncated).toBe(true)
    expect(result.text).toContain('其余技能因长度限制未加载')
    expect(result.text).not.toContain('## 技能：B')
  })

  it('truncates the first oversized skill but keeps its header', () => {
    const result = composeSkillPrompt([skill({ instructions: 'z'.repeat(5000) })], 400)
    expect(result.usedSkillIds).toEqual(['s1'])
    expect(result.truncated).toBe(true)
    expect(result.text).toContain('指令已截断')
  })

  it('returns empty text when there is no budget', () => {
    expect(composeSkillPrompt([skill()], 0)).toEqual({
      text: '',
      usedSkillIds: [],
      truncated: false
    })
  })
})

describe('shouldWriteSkill', () => {
  it('detects skill configuration intent', () => {
    expect(shouldWriteSkill('帮我创建一个技能')).toBe(true)
    expect(shouldWriteSkill('save this as a skill')).toBe(true)
    expect(shouldWriteSkill('你好，帮我写一段代码')).toBe(false)
  })
})

describe('extractSkillDraft', () => {
  it('parses a skill fence and strips it from the content', () => {
    const content = [
      '好的，我来创建这个技能。',
      '```skill',
      JSON.stringify({
        name: '代码审查',
        description: '按规范审查',
        instructions: '先看正确性。',
        tools: ['image', 'bogus', 'image'],
        enabledByDefault: true
      }),
      '```',
      '这个技能会检查正确性。'
    ].join('\n')

    const result = extractSkillDraft(content)
    expect(result?.draft).toMatchObject({
      name: '代码审查',
      description: '按规范审查',
      instructions: '先看正确性。',
      tools: ['image'],
      enabledByDefault: true
    })
    expect(result?.stripped).not.toContain('```skill')
    expect(result?.stripped).toContain('好的，我来创建这个技能。')
    expect(result?.stripped).toContain('这个技能会检查正确性。')
  })

  it('uses the last valid block and keeps an id for updates', () => {
    const content = [
      '```skill',
      '{not json}',
      '```',
      '```skill',
      JSON.stringify({ id: 's9', name: '更新', instructions: '规则' }),
      '```'
    ].join('\n')
    expect(extractSkillDraft(content)?.draft).toMatchObject({
      id: 's9',
      name: '更新'
    })
  })

  it('returns null without a valid block', () => {
    expect(extractSkillDraft('没有围栏')).toBeNull()
    expect(
      extractSkillDraft('```skill\n{"name":"缺少指令"}\n```')
    ).toBeNull()
  })

  it('handles a fence-only answer', () => {
    const result = extractSkillDraft(
      '```skill\n{"name":"纯技能","instructions":"规则"}\n```'
    )
    expect(result?.stripped).toBe('')
  })
})
