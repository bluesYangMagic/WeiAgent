import { describe, expect, it } from 'vitest'
import { LIMITS } from '@shared/constants/limits'
import { buildCodePlanInstruction } from '@shared/lib/code-plan'
import type { CodePlan } from '@shared/domain/workspace'

describe('buildCodePlanInstruction', () => {
  it('requires all confirmed files in one proposal with a continue fallback', () => {
    const plan: CodePlan = {
      summary: '改造',
      steps: [
        {
          id: 'step_1',
          title: '改入口',
          description: '修改入口文件',
          files: ['src/a.ts'],
          risk: 'low'
        }
      ]
    }
    const text = buildCodePlanInstruction(plan)
    expect(text).toContain('同一次')
    expect(text).toContain('全部')
    expect(text).toContain(String(LIMITS.maxProposalFiles))
    expect(text).toContain('继续')
    expect(text).toContain('```code-plan')
    expect(text).toContain('src/a.ts')
    expect(text).toContain('只执行下面列出的步骤')
    expect(text).toContain('不要执行未列出的计划步骤')
  })

  it('only serializes the provided partial steps', () => {
    const selected: CodePlan = {
      summary: '部分执行',
      steps: [
        {
          id: 'step_2',
          title: '只改第二步',
          description: '只执行这个步骤',
          files: ['src/b.ts']
        }
      ]
    }
    const text = buildCodePlanInstruction(selected)
    expect(text).toContain('step_2')
    expect(text).toContain('src/b.ts')
    expect(text).not.toContain('step_1')
    expect(text).not.toContain('src/a.ts')
  })
})
