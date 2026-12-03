/**
 * 工作区代码目录的沙箱读写。
 *
 * 渲染层只传相对路径；主进程解析真实根目录后，用 `realpath + relative`
 * 双重校验，拒绝绝对路径、`..` 与越界符号链接。新建文件时校验最近的
 * 已存在祖先，写入后再校验一次。
 */
import { randomUUID } from 'node:crypto'
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
  lstatSync,
  type Dirent
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type { BrowserWindow } from 'electron'
import type { CodeFileNode } from '@shared/domain/workspace'
import type { WorkspaceRepository } from '../repositories/workspace.repo'

/** 单文件读写上限。 */
const MAX_FILE_BYTES = 1024 * 1024
/** 目录树最大条目数。 */
const MAX_TREE_ENTRIES = 2000
/** 目录树最大深度。 */
const MAX_TREE_DEPTH = 3
/** 目录树跳过的目录/文件（构建产物、缓存、虚拟环境等）。 */
const SKIP_NAMES = new Set([
  '.git',
  'node_modules',
  'dist',
  'out',
  '.DS_Store',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.turbo',
  '.parcel-cache',
  '.cache',
  'coverage',
  '.output',
  '__pycache__',
  '.venv',
  'venv',
  'target',
  '.gradle',
  '.vercel',
  '.netlify'
])

/** 目录树构建中的可变状态。 */
interface WalkState {
  count: number
  truncated: boolean
}

/** 相对路径校验：拒绝空串、绝对路径与空字节。 */
function normalizeRelative(input: string): string {
  if (!input) return ''
  if (input.includes('\0')) throw new Error('路径包含非法字符')
  if (isAbsolute(input)) throw new Error('只接受相对路径')
  return input.replace(/^\.\//, '')
}

/** 确认候选路径位于根目录内。 */
function assertInside(root: string, candidate: string): void {
  const rel = relative(root, candidate)
  if (rel === '') return
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error('路径超出工作区目录')
  }
}

/** 找到最近的已存在祖先并返回其真实路径。 */
function nearestRealAncestor(candidate: string): { ancestor: string; real: string } {
  let current = candidate
  for (;;) {
    try {
      return { ancestor: current, real: realpathSync(current) }
    } catch {
      const parent = dirname(current)
      if (parent === current) throw new Error('无法解析工作区路径')
      current = parent
    }
  }
}

/** 目录选择器；由主进程注入，便于测试替换。 */
export type DirectoryPicker = (window: BrowserWindow | null) => Promise<string | null>

/** 工作区文件服务。 */
export class WorkspaceFilesService {
  constructor(
    private readonly workspaces: WorkspaceRepository,
    private readonly pickDirectory: DirectoryPicker
  ) {}

  /** 返回工作区真实根目录；未配置时给出可操作提示。 */
  rootOf(workspaceId: string): string {
    const workspace = this.workspaces.get(workspaceId)
    if (!workspace) throw new Error('工作区不存在')
    if (workspace.kind !== 'code') throw new Error('当前不是代码工作区')
    if (!workspace.rootPath) throw new Error('请先选择工作区目录')
    return realpathSync(workspace.rootPath)
  }

  /** 弹出目录选择器并保存根目录。 */
  async pickRoot(window: BrowserWindow | null, workspaceId: string): Promise<string | null> {
    const workspace = this.workspaces.get(workspaceId)
    if (!workspace) throw new Error('工作区不存在')
    if (workspace.kind !== 'code') throw new Error('当前不是代码工作区')
    const chosen = await this.pickDirectory(window)
    if (!chosen) return null
    const real = realpathSync(chosen)
    const home = realpathSync(homedir())
    if (real === '/' || real === home) {
      throw new Error('请选择一个具体的项目目录，而不是系统根目录或用户主目录')
    }
    this.workspaces.setRootPath(workspaceId, real)
    return real
  }

  /** 解析相对路径为安全的绝对路径。 */
  private resolveIn(root: string, relativePath: string, forWrite: boolean): string {
    const cleaned = normalizeRelative(relativePath)
    const candidate = cleaned ? resolve(root, cleaned) : root
    assertInside(root, candidate)
    try {
      const real = realpathSync(candidate)
      assertInside(root, real)
      return real
    } catch (error) {
      if (!forWrite) throw error
      // 新文件：校验最近的已存在祖先仍位于根目录内。
      const { ancestor, real } = nearestRealAncestor(dirname(candidate))
      assertInside(root, real)
      return join(real, relative(ancestor, candidate))
    }
  }

  /**
   * 校验一个可写相对路径并返回归一化结果；不会写入任何文件。
   * 供代码助手在生成提案前确认路径位于根目录内。
   */
  assertWritableRelative(workspaceId: string, relativePath: string): string {
    const root = this.rootOf(workspaceId)
    const absolute = this.resolveIn(root, relativePath, true)
    const rel = relative(root, absolute).replace(/\\/g, '/')
    if (!rel) throw new Error('路径不能为空')
    return rel
  }

  /** 展开目录树（默认根目录）。 */
  tree(workspaceId: string, relativePath = ''): CodeFileNode[] {
    const root = this.rootOf(workspaceId)
    const start = this.resolveIn(root, relativePath, false)
    const state: WalkState = { count: 0, truncated: false }
    return this.walk(root, start, state, 0)
  }

  private walk(
    root: string,
    directory: string,
    state: WalkState,
    depth: number
  ): CodeFileNode[] {
    if (state.count >= MAX_TREE_ENTRIES) {
      state.truncated = true
      return []
    }
    let entries: Dirent<string>[]
    try {
      entries = readdirSync(directory, { withFileTypes: true, encoding: 'utf8' })
    } catch {
      return []
    }
    const nodes: CodeFileNode[] = []
    for (const entry of entries) {
      if (state.count >= MAX_TREE_ENTRIES) {
        state.truncated = true
        break
      }
      if (SKIP_NAMES.has(entry.name)) continue
      const absolute = join(directory, entry.name)
      // 跳过符号链接，避免树展开到根目录之外。
      try {
        if (lstatSync(absolute).isSymbolicLink()) continue
      } catch {
        continue
      }
      state.count += 1
      const relativePath = relative(root, absolute)
      if (entry.isDirectory()) {
        const children =
          depth + 1 < MAX_TREE_DEPTH
            ? this.walk(root, absolute, state, depth + 1)
            : []
        nodes.push({
          path: relativePath,
          name: entry.name,
          kind: 'directory',
          children
        })
      } else if (entry.isFile()) {
        nodes.push({ path: relativePath, name: entry.name, kind: 'file' })
      }
    }
    nodes.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'directory' ? -1 : 1
      return a.name.localeCompare(b.name)
    })
    return nodes
  }

  /** 读取文本文件。 */
  read(workspaceId: string, relativePath: string): { path: string; content: string } {
    const root = this.rootOf(workspaceId)
    const absolute = this.resolveIn(root, relativePath, false)
    const info = statSync(absolute)
    if (!info.isFile()) throw new Error('目标不是文件')
    if (info.size > MAX_FILE_BYTES) throw new Error('文件超过 1MB，无法在编辑器中打开')
    const content = readFileSync(absolute, 'utf8')
    if (content.includes('\0')) throw new Error('二进制文件无法在编辑器中打开')
    return { path: relativePath, content }
  }

  /**
   * 在项目根目录内递归搜索文本；大小写不敏感，跳过依赖/构建目录、
   * 符号链接、二进制与超过 1MB 的文件。最多返回 `maxResults` 条（上限 50）。
   */
  search(
    workspaceId: string,
    query: string,
    options: { path?: string; maxResults?: number } = {}
  ): Array<{ path: string; line: number; text: string }> {
    const needle = query.trim().toLowerCase()
    if (!needle) throw new Error('搜索内容不能为空')
    const root = this.rootOf(workspaceId)
    const start = this.resolveIn(root, options.path ?? '', false)
    const limit = Math.max(1, Math.min(50, options.maxResults ?? 20))
    const matches: Array<{ path: string; line: number; text: string }> = []
    let fileCount = 0

    const visit = (directory: string, depth: number): void => {
      if (matches.length >= limit || fileCount >= MAX_TREE_ENTRIES) return
      let entries: Dirent<string>[]
      try {
        entries = readdirSync(directory, { withFileTypes: true, encoding: 'utf8' })
      } catch {
        return
      }
      for (const entry of entries) {
        if (matches.length >= limit || fileCount >= MAX_TREE_ENTRIES) break
        if (SKIP_NAMES.has(entry.name)) continue
        const absolute = join(directory, entry.name)
        let info
        try {
          info = lstatSync(absolute)
        } catch {
          continue
        }
        if (info.isSymbolicLink()) continue
        if (info.isDirectory()) {
          if (depth < 8) visit(absolute, depth + 1)
          continue
        }
        if (!info.isFile() || info.size > MAX_FILE_BYTES) continue
        fileCount += 1
        let content: string
        try {
          content = readFileSync(absolute, 'utf8')
        } catch {
          continue
        }
        if (content.includes('\0')) continue
        const filePath = relative(root, absolute).replace(/\\/g, '/')
        const lines = content.split('\n')
        for (let index = 0; index < lines.length && matches.length < limit; index += 1) {
          const line = lines[index] ?? ''
          if (line.toLowerCase().includes(needle)) {
            matches.push({ path: filePath, line: index + 1, text: line.slice(0, 240) })
          }
        }
      }
    }

    visit(start, 0)
    return matches
  }

  /** 原子写入文本文件。 */
  write(workspaceId: string, relativePath: string, content: string): void {
    if (Buffer.byteLength(content, 'utf8') > MAX_FILE_BYTES) {
      throw new Error('内容超过 1MB，已拒绝写入')
    }
    const root = this.rootOf(workspaceId)
    const absolute = this.resolveIn(root, relativePath, true)
    const directory = dirname(absolute)
    mkdirSync(directory, { recursive: true })
    // 目录创建后重新校验，防止中间层符号链接改变真实位置。
    assertInside(root, realpathSync(directory))
    const temp = join(directory, `.weiagent-${randomUUID()}.tmp`)
    writeFileSync(temp, content, 'utf8')
    renameSync(temp, absolute)
    // 写入后再校验最终位置。
    assertInside(root, realpathSync(absolute))
  }

  /** 读取文件内容供预览；限制大小。 */
  readForPreview(workspaceId: string, relativePath: string): string {
    const root = this.rootOf(workspaceId)
    const absolute = this.resolveIn(root, relativePath, false)
    if (statSync(absolute).size > MAX_FILE_BYTES) {
      throw new Error('文件过大，无法预览')
    }
    return readFileSync(absolute, 'utf8')
  }

  /** 目录名（供界面展示）。 */
  rootLabel(workspaceId: string): string {
    const workspace = this.workspaces.get(workspaceId)
    if (workspace?.kind !== 'code') return ''
    return workspace.rootPath ? basename(workspace.rootPath) : ''
  }
}
