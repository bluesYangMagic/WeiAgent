import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createCanvasDocument } from '@shared/domain/canvas'
import { DEFAULT_SETTINGS } from '@shared/domain/settings'
import type { CodeChatStreamPush } from '@shared/domain/workspace'
import type { ApiProxy } from '../../src/main/services/api-proxy'
import { CodeAgentService } from '../../src/main/services/code-agent.service'
import { WorkspaceFilesService } from '../../src/main/services/workspace-files'
import { WorkspaceRepository } from '../../src/main/repositories/workspace.repo'
import { SettingsRepository } from '../../src/main/repositories/settings.repo'
import { SkillRepository } from '../../src/main/repositories/skill.repo'
import { SkillService } from '../../src/main/services/skill.service'
import { Database } from '../../src/main/storage/database'

let database: Database | null = null
let root: string | null = null

interface Harness {
  repo: WorkspaceRepository
  settings: SettingsRepository
  skills: SkillService
  files: WorkspaceFilesService
  agent: CodeAgentService
  workspaceId: string
  root: string
  calls: Array<Record<string, unknown>>
  pushes: CodeChatStreamPush[]
}

function harness(
  scripts: Array<(body: Record<string, unknown>) => unknown[]>,
  options: { root?: boolean } = {}
): Harness {
  database = new Database(':memory:')
  const repo = new WorkspaceRepository(database)
  const settings = new SettingsRepository(database)
  settings.set({
    ...DEFAULT_SETTINGS,
    defaultProviderId: 'deepseek',
    defaultModel: 'deepseek-chat'
  })
  const workspace = repo.create(
    '代码',
    createCanvasDocument(),
    'deepseek',
    'deepseek-chat',
    'code'
  )
  root = mkdtempSync(join(tmpdir(), 'weiagent-code-agent-'))
  if (options.root !== false) repo.setRootPath(workspace.id, root)
  const files = new WorkspaceFilesService(repo, async () => root)
  const skills = new SkillService(new SkillRepository(database))
  const calls: Array<Record<string, unknown>> = []
  let index = 0
  const api = {
    streamSSE: vi.fn(
      async (
        _path: string,
        opts: {
          body: Record<string, unknown>
          onEvent: (event: unknown) => void
        }
      ) => {
        calls.push(opts.body)
        const script = scripts[Math.min(index, scripts.length - 1)]!
        index += 1
        for (const event of script(opts.body)) {
          opts.onEvent(event)
        }
      }
    )
  }
  const pushes: CodeChatStreamPush[] = []
  const agent = new CodeAgentService(
    repo,
    settings,
    api as unknown as ApiProxy,
    files,
    skills,
    (push) => pushes.push(push)
  )
  return {
    repo,
    settings,
    skills,
    files,
    agent,
    workspaceId: workspace.id,
    root,
    calls,
    pushes
  }
}

async function waitForAssistant(h: Harness): Promise<void> {
  await vi.waitFor(() => {
    expect(
      h.repo
        .listMessages(h.workspaceId, 'code')
        .some((item) => item.role === 'assistant')
    ).toBe(true)
  })
}

afterEach(() => {
  database?.close()
  database = null
  if (root) rmSync(root, { recursive: true, force: true })
  root = null
})

describe('CodeAgentService', () => {
  it('requires a selected project root', () => {
    const h = harness([() => [{ type: 'done' }]], { root: false })
    expect(() =>
      h.agent.send({ workspaceId: h.workspaceId, content: '你好' })
    ).toThrow('请先选择工作区目录')
  })

  it('persists code messages separately from canvas history', async () => {
    const h = harness([
      () => [{ type: 'text-delta', text: '好的' }, { type: 'done' }]
    ])
    h.agent.send({ workspaceId: h.workspaceId, content: '读取项目' })
    await waitForAssistant(h)

    const codeMessages = h.repo.listMessages(h.workspaceId, 'code')
    expect(codeMessages.map((item) => item.role)).toEqual(['user', 'assistant'])
    expect(codeMessages[1]?.content).toContain('好的')
    expect(codeMessages[1]?.scope).toBe('code')
    expect(h.repo.listMessages(h.workspaceId)).toEqual([])

    const messages = h.calls[0]?.messages as Array<Record<string, unknown>>
    expect(
      messages.some(
        (message) =>
          message.role === 'user' && String(message.content).includes('读取项目')
      )
    ).toBe(true)
  })

  it('executes file tools and returns their results', async () => {
    const h = harness([
      () => [
        {
          type: 'tool-handoff',
          calls: [
            {
              id: 'c1',
              name: 'code_read_file',
              arguments: JSON.stringify({ path: 'src/a.ts' })
            }
          ],
          results: [],
          assistantText: ''
        },
        { type: 'done' }
      ],
      () => [{ type: 'text-delta', text: '这个文件导出了 a' }, { type: 'done' }]
    ])
    h.files.write(h.workspaceId, 'src/a.ts', 'export const a = 1\n')
    h.agent.send({ workspaceId: h.workspaceId, content: '读取 src/a.ts' })
    await waitForAssistant(h)

    expect(
      h.pushes.some(
        (push) => push.event.type === 'tool-result' && push.event.ok
      )
    ).toBe(true)
    const assistant = h.repo
      .listMessages(h.workspaceId, 'code')
      .find((item) => item.role === 'assistant')
    expect(assistant?.tools?.[0]?.status).toBe('succeeded')
    expect(assistant?.content).toContain('导出了 a')
    expect(h.calls.length).toBe(2)
  })

  it('emits a proposal, ends the turn, and never writes files', async () => {
    const h = harness([
      () => [
        {
          type: 'tool-handoff',
          calls: [
            {
              id: 'p1',
              name: 'code_propose_edits',
              arguments: JSON.stringify({
                summary: '新增入口',
                files: [{ path: 'src/new.ts', content: 'export const a = 1\n' }]
              })
            }
          ],
          results: [],
          assistantText: ''
        },
        { type: 'done' }
      ]
    ])
    h.agent.send({ workspaceId: h.workspaceId, content: '新增一个入口文件' })
    await vi.waitFor(() => {
      expect(h.pushes.some((push) => push.event.type === 'done')).toBe(true)
    })

    const proposal = h.pushes.find((push) => push.event.type === 'proposal')
    expect(proposal?.event.type === 'proposal').toBe(true)
    if (proposal?.event.type === 'proposal') {
      expect(proposal.event.files[0]?.path).toBe('src/new.ts')
    }
    expect(existsSync(join(h.root, 'src/new.ts'))).toBe(false)
    expect(h.calls.length).toBe(1)

    const assistant = h.repo
      .listMessages(h.workspaceId, 'code')
      .find((item) => item.role === 'assistant')
    expect(assistant?.content).toContain('改动建议')
    expect(assistant?.tools?.[0]?.status).toBe('succeeded')
  })

  it('injects active skills into the code system prompt', async () => {
    const h = harness([
      () => [{ type: 'text-delta', text: '好的' }, { type: 'done' }]
    ])
    h.skills.save(
      {
        name: '代码规范',
        instructions: 'SKILL_CODE_MARKER',
        enabledByDefault: true
      },
      'manual'
    )
    h.agent.send({ workspaceId: h.workspaceId, content: '看一下项目' })
    await waitForAssistant(h)
    const prompt = String(
      (h.calls[0]?.options as { systemPrompt?: string } | undefined)?.systemPrompt
    )
    expect(prompt).toContain('【技能生效】')
    expect(prompt).toContain('SKILL_CODE_MARKER')
    expect(prompt).toContain('代码助手')
  })

  it('maps tools_not_supported to an actionable message', async () => {
    const h = harness([
      () => [
        {
          type: 'error',
          code: 'tools_not_supported',
          message: 'tools not supported'
        },
        { type: 'done' }
      ]
    ])
    h.agent.send({ workspaceId: h.workspaceId, content: '改一下代码' })
    await waitForAssistant(h)
    const assistant = h.repo
      .listMessages(h.workspaceId, 'code')
      .find((item) => item.role === 'assistant')
    expect(assistant?.content).toContain('不支持工具调用')
  })

  it('rejects an active path outside the project root', () => {
    const h = harness([() => [{ type: 'done' }]])
    expect(() =>
      h.agent.send({
        workspaceId: h.workspaceId,
        content: '看看',
        activePath: '../outside.ts'
      })
    ).toThrow()
  })

  it('creates a plan in plan mode without proposing or writing', async () => {
    const h = harness([
      () => [
        {
          type: 'tool-handoff',
          calls: [
            {
              id: 'p1',
              name: 'code_propose_plan',
              arguments: JSON.stringify({
                summary: '改造计划',
                steps: [
                  {
                    title: '改入口',
                    description: '修改入口文件',
                    files: ['src/a.ts'],
                    risk: 'low'
                  }
                ]
              })
            }
          ],
          results: [],
          assistantText: ''
        },
        { type: 'done' }
      ]
    ])
    h.agent.send({
      workspaceId: h.workspaceId,
      content: '规划一下入口改动',
      mode: 'plan'
    })
    await waitForAssistant(h)

    const tools =
      (h.calls[0]?.clientTools as Array<{ name: string }> | undefined)?.map(
        (tool) => tool.name
      ) ?? []
    expect(tools).toEqual(
      expect.arrayContaining([
        'code_list_files',
        'code_read_file',
        'code_search',
        'code_propose_plan'
      ])
    )
    expect(tools).not.toContain('code_propose_edits')

    const assistant = h.repo
      .listMessages(h.workspaceId, 'code')
      .find((item) => item.role === 'assistant')
    expect(assistant?.mode).toBe('plan')
    expect(assistant?.plan?.steps[0]?.id).toBe('step_1')
    expect(assistant?.tools?.[0]?.status).toBe('succeeded')
    expect(h.pushes.some((push) => push.event.type === 'proposal')).toBe(false)
    expect(existsSync(join(h.root, 'src/a.ts'))).toBe(false)
    expect(h.calls.length).toBe(1)
    expect(h.repo.get(h.workspaceId)?.codeMode).toBe('plan')
  })

  it('rejects code_propose_edits in plan mode', async () => {
    const h = harness([
      () => [
        {
          type: 'tool-handoff',
          calls: [
            {
              id: 'e1',
              name: 'code_propose_edits',
              arguments: JSON.stringify({
                files: [{ path: 'src/x.ts', content: 'x' }]
              })
            }
          ],
          results: [],
          assistantText: ''
        },
        { type: 'done' }
      ],
      () => [
        { type: 'text-delta', text: '计划模式不能提交改动' },
        { type: 'done' }
      ],
      () => [{ type: 'done' }]
    ])
    h.agent.send({
      workspaceId: h.workspaceId,
      content: '改一下',
      mode: 'plan'
    })
    await waitForAssistant(h)
    const assistant = h.repo
      .listMessages(h.workspaceId, 'code')
      .find((item) => item.role === 'assistant')
    expect(assistant?.tools?.[0]?.status).toBe('failed')
    expect(assistant?.tools?.[0]?.error).toContain('计划模式')
    expect(h.pushes.some((push) => push.event.type === 'proposal')).toBe(false)
    expect(existsSync(join(h.root, 'src/x.ts'))).toBe(false)
  })

  it('uses the persisted code mode for the next turn', async () => {
    const h = harness([
      () => [{ type: 'text-delta', text: '好的' }, { type: 'done' }]
    ])
    h.repo.setCodeMode(h.workspaceId, 'plan')
    h.agent.send({ workspaceId: h.workspaceId, content: '看看项目' })
    await waitForAssistant(h)

    const user = h.repo
      .listMessages(h.workspaceId, 'code')
      .find((item) => item.role === 'user')
    expect(user?.mode).toBe('plan')
    const tools =
      (h.calls[0]?.clientTools as Array<{ name: string }> | undefined)?.map(
        (tool) => tool.name
      ) ?? []
    expect(tools).toContain('code_propose_plan')
  })

  it('reserves the last plan rounds for submitting the plan', async () => {
    const readRound = (index: number) => () => [
      {
        type: 'tool-handoff',
        calls: [
          {
            id: `r${index}`,
            name: 'code_read_file',
            arguments: JSON.stringify({ path: 'src/a.ts' })
          }
        ],
        results: [],
        assistantText: ''
      },
      { type: 'done' }
    ]
    const scripts = Array.from({ length: 8 }, (_, index) => readRound(index))
    scripts.push(() => [
      {
        type: 'tool-handoff',
        calls: [
          {
            id: 'p1',
            name: 'code_propose_plan',
            arguments: JSON.stringify({
              steps: [
                {
                  title: '改入口',
                  description: '修改入口',
                  files: ['src/a.ts']
                }
              ]
            })
          }
        ],
        results: [],
        assistantText: ''
      },
      { type: 'done' }
    ])
    const h = harness(scripts)
    h.files.write(h.workspaceId, 'src/a.ts', 'export const a = 1\n')
    h.agent.send({
      workspaceId: h.workspaceId,
      content: '规划一下',
      mode: 'plan'
    })
    await waitForAssistant(h)

    expect(h.calls.length).toBe(9)
    const nudgeMessages =
      (h.calls[8]?.messages as Array<Record<string, unknown>> | undefined) ?? []
    expect(
      nudgeMessages.some(
        (message) =>
          message.role === 'user' &&
          String(message.content).includes('立即停止读取文件')
      )
    ).toBe(true)
    expect(
      h.pushes.some(
        (push) =>
          push.event.type === 'status' &&
          push.event.status === 'planning' &&
          String(push.event.message).includes('预算即将用尽')
      )
    ).toBe(true)
    const assistant = h.repo
      .listMessages(h.workspaceId, 'code')
      .find((item) => item.role === 'assistant')
    expect(assistant?.plan?.steps[0]?.id).toBe('step_1')
  })

  it('reports an unsubmitted plan when the plan budget is exhausted', async () => {
    const readRound = (index: number) => () => [
      {
        type: 'tool-handoff',
        calls: [
          {
            id: `r${index}`,
            name: 'code_read_file',
            arguments: JSON.stringify({ path: 'src/a.ts' })
          }
        ],
        results: [],
        assistantText: ''
      },
      { type: 'done' }
    ]
    const scripts = Array.from({ length: 10 }, (_, index) => readRound(index))
    const h = harness(scripts)
    h.files.write(h.workspaceId, 'src/a.ts', 'export const a = 1\n')
    h.agent.send({
      workspaceId: h.workspaceId,
      content: '规划一下',
      mode: 'plan'
    })
    await waitForAssistant(h)

    const assistant = h.repo
      .listMessages(h.workspaceId, 'code')
      .find((item) => item.role === 'assistant')
    expect(assistant?.plan).toBeUndefined()
    expect(assistant?.content).toContain('计划尚未提交')
    expect(assistant?.content).toContain('继续')
  })

  it('nudges an edit request that only replies with text', async () => {
    const h = harness([
      () => [{ type: 'text-delta', text: '我来看看' }, { type: 'done' }],
      () => [
        {
          type: 'tool-handoff',
          calls: [
            {
              id: 'p1',
              name: 'code_propose_edits',
              arguments: JSON.stringify({
                files: [{ path: 'src/x.ts', content: 'x' }]
              })
            }
          ],
          results: [],
          assistantText: ''
        },
        { type: 'done' }
      ]
    ])
    h.agent.send({
      workspaceId: h.workspaceId,
      content: '修复入口文件'
    })
    await waitForAssistant(h)

    expect(h.calls.length).toBe(2)
    const nudgeMessages =
      (h.calls[1]?.messages as Array<Record<string, unknown>> | undefined) ?? []
    expect(
      nudgeMessages.some(
        (message) =>
          message.role === 'user' &&
          String(message.content).includes('没有提交提案')
      )
    ).toBe(true)
    expect(h.pushes.some((push) => push.event.type === 'proposal')).toBe(true)
  })

  it('does not nudge a pure question', async () => {
    const h = harness([
      () => [{ type: 'text-delta', text: '这是 Next.js 项目' }, { type: 'done' }]
    ])
    h.agent.send({
      workspaceId: h.workspaceId,
      content: '这个项目是什么？'
    })
    await waitForAssistant(h)
    expect(h.calls.length).toBe(1)
    expect(h.pushes.some((push) => push.event.type === 'proposal')).toBe(false)
  })
})
