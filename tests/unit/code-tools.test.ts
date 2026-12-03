import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createCanvasDocument } from '@shared/domain/canvas'
import type {
  CodePlan,
  GeneratedFile,
  WorkspaceMode
} from '@shared/domain/workspace'
import { Database } from '../../src/main/storage/database'
import { WorkspaceRepository } from '../../src/main/repositories/workspace.repo'
import { WorkspaceFilesService } from '../../src/main/services/workspace-files'
import {
  codeToolDefinitions,
  executeCodeTool,
  type CodeToolContext
} from '../../src/main/services/code-tools'

let database: Database | null = null
let root: string | null = null

function harness(): {
  files: WorkspaceFilesService
  workspaceId: string
} {
  database = new Database(':memory:')
  const repo = new WorkspaceRepository(database)
  const workspace = repo.create('代码', createCanvasDocument(), null, null, 'code')
  root = mkdtempSync(join(tmpdir(), 'weiagent-code-tools-'))
  repo.setRootPath(workspace.id, root)
  const files = new WorkspaceFilesService(repo, async () => root)
  return { files, workspaceId: workspace.id }
}

function context(
  files: WorkspaceFilesService,
  workspaceId: string,
  onPropose?: (files: GeneratedFile[], summary?: string) => void,
  options: {
    mode?: WorkspaceMode
    onPlan?: (plan: CodePlan) => void
  } = {}
): CodeToolContext {
  return {
    workspaceId,
    files,
    mode: options.mode,
    propose: onPropose ?? (() => undefined),
    plan: options.onPlan
  }
}

afterEach(() => {
  database?.close()
  database = null
  if (root) rmSync(root, { recursive: true, force: true })
  root = null
})

describe('code tools', () => {
  it('lists and reads files with line ranges', () => {
    const { files, workspaceId } = harness()
    files.write(workspaceId, 'src/a.ts', 'line1\nline2\nline3\n')
    const ctx = context(files, workspaceId)

    const listed = executeCodeTool('code_list_files', '{}', ctx)
    expect(String(listed.data.tree)).toContain('src/a.ts')

    const read = executeCodeTool(
      'code_read_file',
      JSON.stringify({ path: 'src/a.ts', startLine: 2, endLine: 2 }),
      ctx
    )
    expect(read.data.content).toBe('line2')
    expect(read.data.totalLines).toBe(4)
    expect(read.data.truncated).toBe(true)
  })

  it('searches text files', () => {
    const { files, workspaceId } = harness()
    files.write(workspaceId, 'src/a.ts', 'const Alpha = 1\n')
    const result = executeCodeTool(
      'code_search',
      JSON.stringify({ query: 'alpha' }),
      context(files, workspaceId)
    )
    expect(result.data.count).toBe(1)
    const matches = result.data.matches as Array<{ path: string; line: number }>
    expect(matches[0]).toMatchObject({ path: 'src/a.ts', line: 1 })
  })

  it('proposes a structured plan in plan mode without writing', () => {
    const { files, workspaceId } = harness()
    const captured: { plan?: CodePlan } = {}
    const ctx = context(files, workspaceId, undefined, {
      mode: 'plan',
      onPlan: (plan) => {
        captured.plan = plan
      }
    })
    const result = executeCodeTool(
      'code_propose_plan',
      JSON.stringify({
        summary: '改造计划',
        steps: [
          {
            title: '新增',
            description: '创建文件',
            files: ['src/new.ts'],
            risk: 'medium'
          },
          {
            title: '修改',
            description: '调整入口',
            files: ['src/a.ts', 'src/a.ts']
          }
        ]
      }),
      ctx
    )
    expect(result.data.count).toBe(2)
    expect(captured.plan?.steps[0]).toMatchObject({
      id: 'step_1',
      title: '新增',
      files: ['src/new.ts'],
      risk: 'medium'
    })
    expect(captured.plan?.steps[1]?.id).toBe('step_2')
    expect(captured.plan?.steps[1]?.files).toEqual(['src/a.ts'])
    expect(existsSync(join(root!, 'src/new.ts'))).toBe(false)
  })

  it('rejects invalid plans and wrong-mode tools', () => {
    const { files, workspaceId } = harness()
    const planCtx = context(files, workspaceId, undefined, {
      mode: 'plan',
      onPlan: () => undefined
    })
    const autoCtx = context(files, workspaceId)

    expect(() =>
      executeCodeTool('code_propose_plan', JSON.stringify({ steps: [] }), planCtx)
    ).toThrow(/至少/)
    expect(() =>
      executeCodeTool(
        'code_propose_plan',
        JSON.stringify({
          steps: Array.from({ length: 13 }, (_, index) => ({
            title: `t${index}`,
            description: 'd'
          }))
        }),
        planCtx
      )
    ).toThrow(/最多/)
    expect(() =>
      executeCodeTool(
        'code_propose_plan',
        JSON.stringify({ steps: [{ title: '', description: 'd' }] }),
        planCtx
      )
    ).toThrow(/title/)
    expect(() =>
      executeCodeTool(
        'code_propose_plan',
        JSON.stringify({
          steps: [{ title: 't', description: 'd', risk: 'extreme' }]
        }),
        planCtx
      )
    ).toThrow(/risk/)
    expect(() =>
      executeCodeTool(
        'code_propose_plan',
        JSON.stringify({
          steps: [{ title: 't', description: 'd', files: ['../x.ts'] }]
        }),
        planCtx
      )
    ).toThrow()

    expect(() =>
      executeCodeTool(
        'code_propose_edits',
        JSON.stringify({ files: [{ path: 'src/x.ts', content: 'x' }] }),
        planCtx
      )
    ).toThrow(/计划模式/)
    expect(() =>
      executeCodeTool(
        'code_propose_plan',
        JSON.stringify({ steps: [{ title: 't', description: 'd' }] }),
        autoCtx
      )
    ).toThrow(/计划模式/)
  })

  it('filters tool definitions by mode', () => {
    const names = (mode: WorkspaceMode): string[] =>
      codeToolDefinitions(mode).map((definition) => definition.function.name)
    expect(names('plan')).toEqual(
      expect.arrayContaining([
        'code_list_files',
        'code_read_file',
        'code_search',
        'code_propose_plan'
      ])
    )
    expect(names('plan')).not.toContain('code_propose_edits')
    expect(names('auto')).toContain('code_propose_edits')
    expect(names('auto')).not.toContain('code_propose_plan')
  })

  it('proposes full-file edits without writing and validates paths', () => {
    const { files, workspaceId } = harness()
    const captured: { files?: GeneratedFile[]; summary?: string } = {}
    const ctx = context(files, workspaceId, (nextFiles, summary) => {
      captured.files = nextFiles
      captured.summary = summary
    })
    const result = executeCodeTool(
      'code_propose_edits',
      JSON.stringify({
        summary: '新增入口',
        files: [{ path: 'src/new.ts', content: 'export const a = 1\n' }]
      }),
      ctx
    )
    expect(result.data.count).toBe(1)
    expect(captured.files?.[0]?.path).toBe('src/new.ts')
    expect(captured.summary).toBe('新增入口')
    expect(existsSync(join(root!, 'src/new.ts'))).toBe(false)

    expect(() =>
      executeCodeTool(
        'code_propose_edits',
        JSON.stringify({ files: [{ path: '../x.ts', content: 'x' }] }),
        ctx
      )
    ).toThrow(/相对路径|越界|超出工作区|不能为空/)
    const twenty = executeCodeTool(
      'code_propose_edits',
      JSON.stringify({
        files: Array.from({ length: 20 }, (_, index) => ({
          path: `f${index}.ts`,
          content: 'x'
        }))
      }),
      ctx
    )
    expect(twenty.data.count).toBe(20)

    expect(() =>
      executeCodeTool(
        'code_propose_edits',
        JSON.stringify({
          files: Array.from({ length: 21 }, (_, index) => ({
            path: `f${index}.ts`,
            content: 'x'
          }))
        }),
        ctx
      )
    ).toThrow(/最多/)
  })
})
