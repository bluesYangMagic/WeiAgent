import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { createCanvasDocument } from '@shared/domain/canvas'
import { Database } from '../../src/main/storage/database'
import { WorkspaceRepository } from '../../src/main/repositories/workspace.repo'

let database: Database | null = null
let tempDir: string | null = null

function harness(): { database: Database; repo: WorkspaceRepository } {
  database = new Database(':memory:')
  return { database, repo: new WorkspaceRepository(database) }
}

afterEach(() => {
  database?.close()
  database = null
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = null
})

describe('WorkspaceRepository', () => {
  it('creates, lists and reads workspaces', () => {
    const { repo } = harness()
    const created = repo.create('海报', createCanvasDocument(800, 600))
    expect(created.title).toBe('海报')
    expect(created.revision).toBe(0)
    expect(repo.list().map((item) => item.id)).toEqual([created.id])
    const loaded = repo.get(created.id)
    expect(loaded?.canvas.meta.width).toBe(800)
    repo.rename(created.id, '新名字')
    expect(repo.get(created.id)?.title).toBe('新名字')
  })

  it('keeps canvas and code workspaces independent', () => {
    const { repo } = harness()
    const canvas = repo.create('画布', createCanvasDocument(), null, null, 'canvas')
    const code = repo.create('代码', createCanvasDocument(), null, null, 'code')
    expect(canvas.kind).toBe('canvas')
    expect(code.kind).toBe('code')
    expect(repo.list('canvas').map((item) => item.id)).toEqual([canvas.id])
    expect(repo.list('code').map((item) => item.id)).toEqual([code.id])

    repo.rename(code.id, '新代码')
    repo.setRootPath(code.id, '/tmp/project')
    repo.delete(canvas.id)
    expect(repo.get(code.id)?.title).toBe('新代码')
    expect(repo.get(code.id)?.rootPath).toBe('/tmp/project')
    expect(repo.list('code')).toHaveLength(1)
    expect(repo.list('canvas')).toHaveLength(0)
  })

  it('migrates an old combined workspace into independent canvas/code rows', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'weiagent-db-'))
    const file = join(tempDir, 'old.db')
    const raw = new DatabaseSync(file)
    raw.exec(`CREATE TABLE workspaces (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      canvas TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 0,
      root_path TEXT,
      provider_id TEXT,
      model TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`)
    raw.exec(
      `INSERT INTO workspaces (id, title, canvas, root_path, created_at, updated_at)
       VALUES ('w1', '旧工作区', '{}', '/tmp/project', '2026-01-01', '2026-01-01')`
    )
    raw.close()

    database = new Database(file)
    const repo = new WorkspaceRepository(database)
    const canvas = repo.list('canvas')[0]
    const code = repo.list('code')[0]
    expect(canvas?.id).toBe('w1')
    expect(canvas?.kind).toBe('canvas')
    expect(repo.get('w1')?.rootPath).toBeNull()
    expect(code?.title).toBe('旧工作区（代码）')
    expect(code?.kind).toBe('code')
    expect(repo.get(code!.id)?.rootPath).toBe('/tmp/project')
  })

  it('saves the canvas with optimistic locking', () => {
    const { repo } = harness()
    const created = repo.create('x', createCanvasDocument())
    const doc = createCanvasDocument(1024, 768)
    const first = repo.saveCanvas(created.id, doc, 0)
    expect(first).toEqual({ ok: true, revision: 1 })
    const stale = repo.saveCanvas(created.id, doc, 0)
    expect(stale).toEqual({ ok: false, revision: 1 })
    expect(repo.get(created.id)?.canvas.meta.width).toBe(1024)
  })

  it('stores messages in order', () => {
    const { repo } = harness()
    const created = repo.create('x', createCanvasDocument())
    repo.addMessage(created.id, 'user', '你好')
    repo.addMessage(created.id, 'assistant', '好的', [
      { name: 'canvas_add_layer', status: 'succeeded', summary: '新增图层' }
    ])
    const messages = repo.listMessages(created.id)
    expect(messages.map((item) => item.role)).toEqual(['user', 'assistant'])
    expect(messages[1]?.tools?.[0]?.name).toBe('canvas_add_layer')
  })

  it('scopes canvas and code messages separately', () => {
    const { repo } = harness()
    const created = repo.create('x', createCanvasDocument())
    repo.addMessage(created.id, 'user', '画布消息')
    repo.addMessage(
      created.id,
      'user',
      '代码消息',
      undefined,
      undefined,
      undefined,
      undefined,
      'code'
    )
    expect(repo.listMessages(created.id).map((item) => item.content)).toEqual([
      '画布消息'
    ])
    expect(
      repo.listMessages(created.id, 'code').map((item) => item.content)
    ).toEqual(['代码消息'])
    expect(repo.listMessages(created.id)[0]?.scope).toBe('canvas')
    expect(repo.listMessages(created.id, 'code')[0]?.scope).toBe('code')
  })

  it('persists the code mode and plan document', () => {
    const { repo } = harness()
    const created = repo.create('x', createCanvasDocument())
    expect(created.codeMode).toBe('auto')
    repo.setCodeMode(created.id, 'plan')
    expect(repo.get(created.id)?.codeMode).toBe('plan')

    const plan = {
      summary: '计划',
      steps: [
        {
          id: 'step_1',
          title: '改文件',
          description: '修改入口',
          files: ['src/a.ts'],
          risk: 'low' as const
        }
      ]
    }
    repo.addMessage(
      created.id,
      'assistant',
      '计划',
      undefined,
      'plan',
      undefined,
      undefined,
      'code',
      plan
    )
    const message = repo.listMessages(created.id, 'code')[0]
    expect(message?.plan).toEqual(plan)
    expect(message?.mode).toBe('plan')
    expect(repo.listMessages(created.id)).toEqual([])
  })

  it('persists the workspace skill selection', () => {
    const { repo } = harness()
    const created = repo.create('x', createCanvasDocument())
    expect(created.skillIds).toBeNull()
    repo.setSkills(created.id, ['a', 'b', 'a'])
    expect(repo.get(created.id)?.skillIds).toEqual(['a', 'b'])
    // 切换技能不刷新 updated_at，避免改变列表排序。
    expect(repo.get(created.id)?.updatedAt).toBe(created.updatedAt)
    repo.setSkills(created.id, [])
    expect(repo.get(created.id)?.skillIds).toEqual([])
    repo.setSkills(created.id, null)
    expect(repo.get(created.id)?.skillIds).toBeNull()
  })

  it('round-trips message attachment ids', () => {
    const { repo } = harness()
    const created = repo.create('x', createCanvasDocument())
    const ids = ['a'.repeat(32), 'b'.repeat(32)]
    const message = repo.addMessage(
      created.id,
      'user',
      '看图',
      undefined,
      undefined,
      undefined,
      ids
    )
    expect(message.attachmentIds).toEqual(ids)
    const loaded = repo.listMessages(created.id)[0]
    expect(loaded?.attachmentIds).toEqual(ids)
    expect(loaded?.referenceAssetId).toBeUndefined()
  })

  it('registers assets and exposes them to the media layer', () => {
    const { repo } = harness()
    const created = repo.create('x', createCanvasDocument())
    repo.saveAsset(created.id, {
      id: 'a'.repeat(32),
      name: 'a.png',
      mime: 'image/png',
      size: 10,
      kind: 'image',
      createdAt: '2026-01-01'
    })
    expect(repo.hasAsset('a'.repeat(32))).toBe(true)
    expect(repo.listAssetIds()).toEqual(['a'.repeat(32)])
    expect(repo.listAssets(created.id)[0]?.name).toBe('a.png')
  })

  it('cascades delete to messages and assets', () => {
    const { repo, database: db } = harness()
    const created = repo.create('x', createCanvasDocument())
    repo.addMessage(created.id, 'user', 'hi')
    repo.saveAsset(created.id, {
      id: 'b'.repeat(32),
      name: 'b.png',
      mime: 'image/png',
      size: 1,
      kind: 'image',
      createdAt: '2026-01-01'
    })
    repo.delete(created.id)
    expect(repo.get(created.id)).toBeNull()
    expect(repo.listMessages(created.id)).toEqual([])
    expect(repo.hasAsset('b'.repeat(32))).toBe(false)
    expect(db).toBeTruthy()
  })
})
