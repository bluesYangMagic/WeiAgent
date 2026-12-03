import { describe, expect, it } from 'vitest'
import type { Skill } from '@shared/domain/skill'
import {
  buildImportInputs,
  isSkillFileName,
  parseSkillFile,
  planSkillImport,
  skillFileBaseName,
  uniqueSkillName
} from '@shared/lib/skill-import'

function skill(overrides: Partial<Skill> = {}): Skill {
  return {
    id: 's1',
    name: '代码审查',
    description: '旧说明',
    instructions: '旧指令',
    tools: ['image'],
    enabledByDefault: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides
  }
}

describe('markdown skill parsing', () => {
  it('reads frontmatter and body', () => {
    const parsed = parseSkillFile(
      'review.md',
      [
        '---',
        'name: 代码审查',
        'description: 按规范审查',
        'tools: [image, vision]',
        'enabledByDefault: true',
        '---',
        '先看正确性。'
      ].join('\n')
    )
    expect(parsed.errors).toEqual([])
    expect(parsed.items[0]).toMatchObject({
      name: '代码审查',
      description: '按规范审查',
      instructions: '先看正确性。',
      tools: ['image', 'vision'],
      enabledByDefault: true,
      fallbackName: 'review'
    })
  })

  it('supports quoted values with colons and a tools list', () => {
    const parsed = parseSkillFile(
      'x.md',
      [
        '---',
        'Name: "A: B"',
        'description: "说明: 含冒号"',
        'tools:',
        '  - image',
        '  - vision',
        'enabled_by_default: yes',
        '---',
        '规则'
      ].join('\n')
    )
    expect(parsed.items[0]).toMatchObject({
      name: 'A: B',
      description: '说明: 含冒号',
      tools: ['image', 'vision'],
      enabledByDefault: true
    })
  })

  it('supports folded block scalars', () => {
    const parsed = parseSkillFile(
      'x.md',
      ['---', 'name: 测试', 'description: >', '  第一行', '  第二行', '---', '规则'].join(
        '\n'
      )
    )
    expect(parsed.items[0]?.description).toBe('第一行 第二行')
  })

  it('falls back to the first H1, then the filename', () => {
    const heading = parseSkillFile('x.md', '# 标题技能\n\n规则正文')
    expect(heading.items[0]?.name).toBe('标题技能')
    expect(heading.items[0]?.instructions).toContain('规则正文')

    const filename = parseSkillFile('审查.md', '规则正文')
    expect(filename.items[0]?.name).toBeUndefined()
    expect(filename.items[0]?.fallbackName).toBe('审查')
  })

  it('rejects generic filenames and unclosed frontmatter', () => {
    expect(parseSkillFile('SKILL.md', '没有标题').errors[0]).toContain('缺少技能名称')
    expect(parseSkillFile('x.md', '---\nname: A\n没有结束').errors[0]).toContain(
      'frontmatter'
    )
  })

  it('strips a BOM and normalizes CRLF', () => {
    const parsed = parseSkillFile(
      'x.md',
      '﻿---\r\nname: A\r\n---\r\n规则'
    )
    expect(parsed.items[0]).toMatchObject({ name: 'A', instructions: '规则' })
  })

  it('validates instructions, name and description lengths', () => {
    expect(parseSkillFile('x.md', '   ').errors[0]).toContain('指令为空')
    expect(
      parseSkillFile('x.md', `---\nname: ${'长'.repeat(61)}\n---\n规则`).errors[0]
    ).toContain('名称')
    const longDescription = parseSkillFile(
      'x.md',
      `---\nname: A\ndescription: ${'说'.repeat(400)}\n---\n规则`
    )
    expect(longDescription.items[0]?.description?.length).toBe(300)
    expect(longDescription.items[0]?.warnings.join(' ')).toContain('截断')
  })

  it('keeps an explicit empty description and filters unknown tools', () => {
    const parsed = parseSkillFile(
      'x.md',
      ['---', 'name: A', 'description: ""', 'tools: [image, web]', '---', '规则'].join(
        '\n'
      )
    )
    expect(parsed.items[0]?.description).toBe('')
    expect(parsed.items[0]?.tools).toEqual(['image'])
    expect(parsed.items[0]?.warnings.join(' ')).toContain('web')
  })
})

describe('json skill parsing', () => {
  it('accepts one object and falls back to the filename', () => {
    const parsed = parseSkillFile(
      '审查.json',
      JSON.stringify({ instructions: '规则', tools: ['vision'] })
    )
    expect(parsed.items[0]).toMatchObject({
      fallbackName: '审查',
      instructions: '规则',
      tools: ['vision']
    })
  })

  it('accepts {skills:[]} and content aliases', () => {
    const parsed = parseSkillFile(
      'bundle.json',
      JSON.stringify({
        skills: [
          { name: 'A', content: 'a', enabled: true },
          { name: 'B', instructions: 'b', tools: ['image', 'web'] }
        ]
      })
    )
    expect(parsed.items).toHaveLength(2)
    expect(parsed.items[0]).toMatchObject({ name: 'A', enabledByDefault: true })
    expect(parsed.items[1]?.tools).toEqual(['image'])
    expect(parsed.items[1]?.warnings.join(' ')).toContain('web')
  })

  it('reports invalid entries without dropping valid ones', () => {
    const parsed = parseSkillFile(
      'bundle.json',
      JSON.stringify([{ name: 'A', instructions: 'a' }, null, { name: 'B' }])
    )
    expect(parsed.items).toHaveLength(1)
    expect(parsed.errors).toHaveLength(2)
    expect(parsed.errors[0]).toContain('第 2 项')
    expect(parsed.errors[1]).toContain('instructions')
  })

  it('rejects invalid JSON and empty bundles', () => {
    expect(parseSkillFile('x.json', '{oops').errors[0]).toContain('JSON 解析失败')
    expect(parseSkillFile('x.json', '{"skills":[]}').errors[0]).toContain('没有可导入')
  })
})

describe('text parsing and file names', () => {
  it('imports a txt file by filename', () => {
    const parsed = parseSkillFile('写作.txt', '先给结论。')
    expect(parsed.items[0]).toMatchObject({
      instructions: '先给结论。',
      fallbackName: '写作'
    })
  })

  it('validates names and extensions', () => {
    expect(isSkillFileName('a.MD')).toBe(true)
    expect(isSkillFileName('a.pdf')).toBe(false)
    expect(skillFileBaseName('/tmp/审查.md')).toBe('审查')
    expect(parseSkillFile('a.pdf', 'x').errors[0]).toContain('不支持')
    expect(parseSkillFile('skill.txt', 'x').errors[0]).toContain('缺少技能名称')
  })
})

describe('import planning and merging', () => {
  it('matches by exact name or id and merges absent fields on update', () => {
    const existing = skill()
    const parsed = parseSkillFile(
      'x.md',
      ['---', 'name: 代码审查', '---', '新指令'].join('\n')
    )
    const plan = planSkillImport(parsed.items, [existing])
    expect(plan[0]).toMatchObject({
      match: existing,
      defaultAction: 'update',
      resolvedName: '代码审查'
    })

    const built = buildImportInputs(plan, {}, [existing])
    expect(built.items[0]?.input).toEqual({
      id: 's1',
      name: '代码审查',
      description: '旧说明',
      instructions: '新指令',
      tools: ['image'],
      enabledByDefault: true
    })
    expect(built.defaultEnabledCount).toBe(1)
  })

  it('clears fields that are explicitly empty and updates default count', () => {
    const existing = skill()
    const parsed = parseSkillFile(
      'x.md',
      [
        '---',
        'name: 代码审查',
        'description: ""',
        'tools: []',
        'enabledByDefault: false',
        '---',
        '新指令'
      ].join('\n')
    )
    const built = buildImportInputs(planSkillImport(parsed.items, [existing]), {}, [
      existing
    ])
    expect(built.items[0]?.input).toMatchObject({
      description: '',
      tools: [],
      enabledByDefault: false
    })
    expect(built.defaultEnabledCount).toBe(0)
  })

  it('updates by an explicit id and drops an unknown id', () => {
    const existing = skill()
    const byId = parseSkillFile(
      'x.json',
      JSON.stringify({ id: existing.id, name: '新名字', instructions: '规则' })
    )
    expect(planSkillImport(byId.items, [existing])[0]?.match?.id).toBe(existing.id)

    // 没有显式名称时，id 匹配的更新保留原名称，不被文件名覆盖。
    const noName = parseSkillFile(
      '不相关文件名.json',
      JSON.stringify({ id: existing.id, instructions: '只改指令' })
    )
    const renamed = planSkillImport(noName.items, [existing])
    expect(renamed[0]?.resolvedName).toBe(existing.name)
    const built = buildImportInputs(renamed, {}, [existing])
    expect(built.items[0]?.input.name).toBe(existing.name)
    expect(built.items[0]?.input.description).toBe(existing.description)

    const unknown = parseSkillFile(
      'y.json',
      JSON.stringify({ id: 'missing', name: '新技能', instructions: '规则' })
    )
    const plan = planSkillImport(unknown.items, [existing])
    expect(plan[0]?.match).toBeNull()
    expect(plan[0]?.warnings.join(' ')).toContain('ID 不存在')
  })

  it('dedupes repeated targets and respects the skill cap', () => {
    const existing = skill()
    const duplicate = parseSkillFile(
      'x.json',
      JSON.stringify([
        { name: '代码审查', instructions: 'a' },
        { name: '代码审查', instructions: 'b' }
      ])
    )
    const plan = planSkillImport(duplicate.items, [existing])
    expect(plan[0]?.defaultAction).toBe('update')
    expect(plan[1]?.defaultAction).toBe('skip')

    const fresh = parseSkillFile(
      'y.json',
      JSON.stringify([{ name: '新一', instructions: 'a' }, { name: '新二', instructions: 'b' }])
    )
    const capped = planSkillImport(fresh.items, [existing], 1)
    expect(capped[0]?.defaultAction).toBe('create')
    expect(capped[1]?.defaultAction).toBe('skip')
    expect(capped[1]?.blockedReason).toContain('上限')
  })

  it('builds copies with unique names and blocks over-cap copies', () => {
    const existing = skill()
    const parsed = parseSkillFile(
      'x.md',
      ['---', 'name: 代码审查', '---', '新指令'].join('\n')
    )
    const plan = planSkillImport(parsed.items, [existing])
    const copied = buildImportInputs(plan, { 0: 'copy' }, [existing])
    expect(copied.items[0]?.name).toBe('代码审查 (2)')
    expect(copied.items[0]?.input.name).toBe('代码审查 (2)')
    expect(copied.items[0]?.input.id).toBeUndefined()

    const blocked = buildImportInputs(plan, { 0: 'copy' }, [
      ...Array.from({ length: 50 }, (_, index) =>
        skill({ id: `s${index}`, name: `技能${index}`, enabledByDefault: false })
      )
    ])
    expect(blocked.items).toEqual([])
    expect(blocked.blocked[0]?.reason).toContain('上限')
  })

  it('blocks a rename that collides with another skill', () => {
    const first = skill()
    const second = skill({ id: 's2', name: '另一个' })
    const parsed = parseSkillFile(
      'x.json',
      JSON.stringify({ id: first.id, name: '另一个', instructions: '规则' })
    )
    const plan = planSkillImport(parsed.items, [first, second])
    const built = buildImportInputs(plan, { 0: 'update' }, [first, second])
    expect(built.blocked[0]?.reason).toContain('重复')
  })

  it('uniquifies names safely', () => {
    expect(uniqueSkillName('A', new Set(['A']))).toBe('A (2)')
    expect(uniqueSkillName('A', new Set(['A', 'A (2)']))).toBe('A (3)')
    const long = uniqueSkillName('x'.repeat(60), new Set(['x'.repeat(60)]))
    expect(long.length).toBeLessThanOrEqual(60)
    expect(long.endsWith(' (2)')).toBe(true)
  })
})
