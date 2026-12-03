import { existsSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createCanvasDocument } from '@shared/domain/canvas'
import { Database } from '../../src/main/storage/database'
import { WorkspaceRepository } from '../../src/main/repositories/workspace.repo'
import { WorkspaceFilesService } from '../../src/main/services/workspace-files'

let database: Database | null = null
let root: string | null = null

function harness(): { service: WorkspaceFilesService; workspaceId: string } {
  database = new Database(':memory:')
  const repo = new WorkspaceRepository(database)
  const workspace = repo.create('代码', createCanvasDocument(), null, null, 'code')
  root = mkdtempSync(join(tmpdir(), 'weiagent-workspace-'))
  repo.setRootPath(workspace.id, root)
  const service = new WorkspaceFilesService(repo, async () => root)
  return { service, workspaceId: workspace.id }
}

afterEach(() => {
  database?.close()
  database = null
  if (root) rmSync(root, { recursive: true, force: true })
  root = null
})

describe('WorkspaceFilesService', () => {
  it('writes nested files atomically and reads them back', () => {
    const { service, workspaceId } = harness()
    service.write(workspaceId, 'src/deep/file.ts', 'export const a = 1\n')
    expect(service.read(workspaceId, 'src/deep/file.ts').content).toBe(
      'export const a = 1\n'
    )
    const tree = service.tree(workspaceId)
    const src = tree.find((node) => node.name === 'src')
    expect(src?.kind).toBe('directory')
    expect(src?.path).toBe('src')
    expect(src?.children?.[0]?.path).toBe('src/deep')
  })

  it('rejects absolute paths and traversal', () => {
    const { service, workspaceId } = harness()
    expect(() => service.read(workspaceId, '/etc/hosts')).toThrow()
    expect(() => service.read(workspaceId, '../outside.txt')).toThrow()
    expect(() => service.write(workspaceId, '../outside.txt', 'x')).toThrow()
  })

  it('validates writable paths without writing', () => {
    const { service, workspaceId } = harness()
    expect(service.assertWritableRelative(workspaceId, 'src/new/file.ts')).toBe(
      'src/new/file.ts'
    )
    expect(() => service.assertWritableRelative(workspaceId, '/etc/hosts')).toThrow()
    expect(() =>
      service.assertWritableRelative(workspaceId, '../outside.txt')
    ).toThrow()
    expect(existsSync(join(root!, 'src/new/file.ts'))).toBe(false)
  })

  it('searches text files recursively with limits', () => {
    const { service, workspaceId } = harness()
    service.write(workspaceId, 'src/a.ts', 'const Alpha = 1\nconst beta = 2\n')
    service.write(workspaceId, 'src/b.ts', '// alpha here\n')
    service.write(workspaceId, 'node_modules/x.js', 'alpha')
    service.write(workspaceId, 'bin.dat', 'alpha\0')
    const matches = service.search(workspaceId, 'alpha')
    expect(matches.map((item) => `${item.path}:${item.line}`)).toEqual(
      expect.arrayContaining(['src/a.ts:1', 'src/b.ts:1'])
    )
    expect(matches.some((item) => item.path.startsWith('node_modules'))).toBe(false)
    expect(matches.some((item) => item.path === 'bin.dat')).toBe(false)
    expect(service.search(workspaceId, 'alpha', { maxResults: 1 })).toHaveLength(1)
  })

  it('rejects symlinks that escape the root', () => {
    const { service, workspaceId } = harness()
    if (!existsSync('/etc/hosts')) return
    symlinkSync('/etc', join(root!, 'etc'))
    expect(() => service.read(workspaceId, 'etc/hosts')).toThrow()
  })

  it('rejects binary and oversized files', () => {
    const { service, workspaceId } = harness()
    service.write(workspaceId, 'bin.dat', 'a\0b')
    expect(() => service.read(workspaceId, 'bin.dat')).toThrow()
    expect(() => service.write(workspaceId, 'big.txt', 'x'.repeat(1024 * 1024 + 1))).toThrow()
  })

  it('skips build/cache directories but keeps source build dirs', () => {
    const { service, workspaceId } = harness()
    service.write(workspaceId, '.next/cache/a.js', 'needle')
    service.write(workspaceId, '.nuxt/a.js', 'needle')
    service.write(workspaceId, 'coverage/a.js', 'needle')
    service.write(workspaceId, 'src/build/keep.ts', 'needle')
    const treePaths = JSON.stringify(service.tree(workspaceId))
    expect(treePaths).not.toContain('.next')
    expect(treePaths).not.toContain('.nuxt')
    expect(treePaths).not.toContain('coverage')
    expect(treePaths).toContain('src/build')
    const matches = service.search(workspaceId, 'needle')
    expect(matches.some((item) => item.path.startsWith('.next'))).toBe(false)
    expect(matches.some((item) => item.path === 'src/build/keep.ts')).toBe(true)
  })

  it('requires a configured root', () => {
    database = new Database(':memory:')
    const repo = new WorkspaceRepository(database)
    const workspace = repo.create('无目录', createCanvasDocument(), null, null, 'code')
    const service = new WorkspaceFilesService(repo, async () => null)
    expect(() => service.tree(workspace.id)).toThrow('请先选择工作区目录')
  })
})
