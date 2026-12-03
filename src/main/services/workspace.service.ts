/**
 * 工作区管理：CRUD、画布乐观锁保存、消息与资产上传。
 *
 * 与聊天完全独立：工作区有自己的表、通道与消息流，避免影响现有会话逻辑。
 */
import { openAsBlob } from 'node:fs'
import { stat } from 'node:fs/promises'
import { basename, extname } from 'node:path'
import { dialog, nativeImage, type BrowserWindow } from 'electron'
import type { AttachmentMeta } from '@shared/domain/attachment'
import type { CanvasAsset, CanvasDocument } from '@shared/domain/canvas'
import { createCanvasDocument, parseCanvasDocument } from '@shared/domain/canvas'
import type {
  WorkspaceKind,
  WorkspaceMessage,
  WorkspaceMode,
  WorkspaceRecord,
  WorkspaceSummary
} from '@shared/domain/workspace'
import { classifyPastedMedia } from '@shared/lib/attachment'
import type { ApiProxy } from './api-proxy'
import type { WorkspaceRepository } from '../repositories/workspace.repo'
import type { SettingsRepository } from '../repositories/settings.repo'
import { toAttachmentMeta, type UploadMetaWire } from './generation.service'

/** 工作区图片上传的大小上限（与侧车一致）。 */
const MAX_IMAGE_BYTES = 20 * 1024 * 1024
/** 允许的图片扩展名与 MIME。 */
const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif'
}

/**
 * 工作区上传与聊天共用的侧车会话命名空间。
 *
 * 侧车按 `conversation_id` 校验附件归属；聊天载荷使用 `workspace:<id>`，
 * 上传也必须一致，否则附件无法作为多模态内容加载。
 */
function workspaceConversationId(workspaceId: string): string {
  return `workspace:${workspaceId}`
}

/** 创建工作区的输入。 */
export interface CreateWorkspaceInput {
  title?: string
  kind?: WorkspaceKind
  width?: number
  height?: number
  providerId?: string | null
  model?: string | null
}

/** 工作区服务。 */
export class WorkspaceService {
  constructor(
    private readonly workspaces: WorkspaceRepository,
    private readonly settings: SettingsRepository,
    private readonly api: ApiProxy
  ) {}

  /** 列表；可按类型过滤。 */
  list(kind?: WorkspaceKind): WorkspaceSummary[] {
    return this.workspaces.list(kind)
  }

  /** 读取并校验工作区类型。 */
  private requireKind(id: string, kind: WorkspaceKind): WorkspaceRecord {
    const record = this.workspaces.get(id)
    if (!record) throw new Error('工作区不存在')
    if (record.kind !== kind) {
      throw new Error(kind === 'canvas' ? '当前不是画布工作区' : '当前不是代码工作区')
    }
    return record
  }

  /** 读取完整工作区。 */
  get(id: string): WorkspaceRecord | null {
    return this.workspaces.get(id)
  }

  /** 新建工作区，默认沿用全局默认模型。 */
  create(input: CreateWorkspaceInput = {}): WorkspaceRecord {
    const settings = this.settings.get()
    const kind: WorkspaceKind = input.kind === 'code' ? 'code' : 'canvas'
    const canvas = createCanvasDocument(input.width ?? 1280, input.height ?? 800)
    return this.workspaces.create(
      input.title?.trim() || (kind === 'code' ? '未命名代码工作区' : '未命名工作区'),
      canvas,
      input.providerId ?? settings.defaultProviderId,
      input.model ?? settings.defaultModel,
      kind
    )
  }

  /** 重命名。 */
  rename(id: string, title: string): void {
    const trimmed = title.trim()
    if (!trimmed) throw new Error('名称不能为空')
    this.workspaces.rename(id, trimmed.slice(0, 200))
  }

  /** 删除。 */
  delete(id: string): void {
    this.workspaces.delete(id)
  }

  /**
   * 保存画布；`baseRevision` 落后时拒绝覆盖并返回最新版本。
   */
  saveCanvas(
    id: string,
    input: unknown,
    baseRevision: number
  ): { revision: number; canvas: CanvasDocument } {
    this.requireKind(id, 'canvas')
    let canvas: CanvasDocument
    try {
      canvas = parseCanvasDocument(input)
    } catch {
      throw new Error('画布文档格式无效，已拒绝保存')
    }
    const saved = this.workspaces.saveCanvas(id, canvas, baseRevision)
    if (!saved.ok) {
      throw new Error('画布已在其他位置被修改，请刷新后重试')
    }
    return { revision: saved.revision, canvas }
  }

  /** 设置工作区使用的模型。 */
  setModel(id: string, providerId: string | null, model: string | null): void {
    this.workspaces.setModel(id, providerId, model)
  }

  /** 设置对话模式（plan / auto）。 */
  setMode(id: string, mode: WorkspaceMode): void {
    this.requireKind(id, 'canvas')
    this.workspaces.setMode(id, mode)
  }

  /** 设置代码助手的独立模式。 */
  setCodeMode(id: string, mode: WorkspaceMode): void {
    this.requireKind(id, 'code')
    this.workspaces.setCodeMode(id, mode)
  }

  /** 设置工作区启用的技能；`null` 恢复默认。 */
  setSkills(id: string, skillIds: string[] | null): void {
    this.requireKind(id, 'canvas')
    this.workspaces.setSkills(id, skillIds)
  }

  /** 对话记录。 */
  messages(id: string): WorkspaceMessage[] {
    return this.workspaces.listMessages(id)
  }

  /**
   * 导入画布图片。
   *
   * 不能复用 `attachments.pick`：它要求会话 ID 且写入带外键的 attachments 表。
   */
  async uploadAsset(
    window: BrowserWindow | null,
    workspaceId: string
  ): Promise<CanvasAsset[]> {
    const options: Electron.OpenDialogOptions = {
      title: '选择画布图片',
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif'] }]
    }
    const result = window
      ? await dialog.showOpenDialog(window, options)
      : await dialog.showOpenDialog(options)
    if (result.canceled) return []
    return this.uploadFiles(workspaceId, result.filePaths)
  }

  /** 选择一张参考图；只登记资产，不往画布加图层。 */
  async pickReference(
    window: BrowserWindow | null,
    workspaceId: string
  ): Promise<CanvasAsset | null> {
    const options: Electron.OpenDialogOptions = {
      title: '选择参考图',
      properties: ['openFile'],
      filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg'] }]
    }
    const result = window
      ? await dialog.showOpenDialog(window, options)
      : await dialog.showOpenDialog(options)
    const filePath = result.filePaths[0]
    if (result.canceled || !filePath) return null
    const assets = await this.uploadFiles(workspaceId, [filePath])
    return assets[0] ?? null
  }

  /** 工作台对话：多选图片，作为待发送附件。 */
  async pickChatAttachments(
    window: BrowserWindow | null,
    workspaceId: string
  ): Promise<AttachmentMeta[]> {
    const options: Electron.OpenDialogOptions = {
      title: '选择图片',
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif'] }]
    }
    const result = window
      ? await dialog.showOpenDialog(window, options)
      : await dialog.showOpenDialog(options)
    if (result.canceled) return []
    const metas: AttachmentMeta[] = []
    for (const filePath of result.filePaths) {
      const info = await stat(filePath)
      if (!info.isFile()) continue
      const mime = this.requireImageMime(filePath, info.size)
      const meta = await this.uploadBlob(
        workspaceId,
        await openAsBlob(filePath, { type: mime }),
        basename(filePath),
        mime
      )
      metas.push(toAttachmentMeta(meta))
    }
    return metas
  }

  /** 工作台对话：上传粘贴的图片字节。 */
  async uploadChatAttachment(input: {
    workspaceId: string
    name: string
    mime?: string
    data: Uint8Array | ArrayBuffer
  }): Promise<AttachmentMeta> {
    // 渲染层已识别过；主进程重做一次，避免被攻陷的渲染进程伪造类型。
    const media = classifyPastedMedia(input.name, input.mime)
    if (!media || media.kind !== 'image') throw new Error('仅支持粘贴图片')
    const bytes =
      input.data instanceof Uint8Array ? input.data : new Uint8Array(input.data)
    if (bytes.byteLength === 0) throw new Error('粘贴的文件为空')
    if (bytes.byteLength > MAX_IMAGE_BYTES) {
      throw new Error(
        `文件「${media.name}」超出大小上限（${Math.round(MAX_IMAGE_BYTES / (1024 * 1024))}MB）`
      )
    }
    // 复制成独立 ArrayBuffer，避免 Blob 继承原缓冲的 byteOffset。
    const buffer = bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength
    ) as ArrayBuffer
    const meta = await this.uploadBlob(
      input.workspaceId,
      new Blob([buffer], { type: media.mime }),
      media.name,
      media.mime
    )
    return toAttachmentMeta(meta)
  }

  /** 校验图片大小与扩展名，返回 MIME。 */
  private requireImageMime(filePath: string, size: number): string {
    if (size > MAX_IMAGE_BYTES) {
      throw new Error(`图片「${basename(filePath)}」超过 20MB 上限`)
    }
    const mime = IMAGE_MIME[extname(filePath).toLowerCase()]
    if (!mime) throw new Error(`不支持的图片类型：${basename(filePath)}`)
    return mime
  }

  /** 上传图片字节并把结果登记为工作区资产。 */
  private async uploadBlob(
    workspaceId: string,
    file: Blob,
    name: string,
    mime: string
  ): Promise<UploadMetaWire> {
    const form = new FormData()
    form.append('conversation_id', workspaceConversationId(workspaceId))
    form.append('kind', 'image')
    form.append('file', file, name)
    const meta = await this.api.upload<UploadMetaWire>('/v1/uploads', form)
    this.workspaces.saveAsset(workspaceId, {
      id: meta.id,
      name: meta.name,
      mime: meta.mime,
      size: meta.size,
      kind: meta.kind,
      createdAt: meta.createdAt
    })
    return meta
  }

  /** 上传一组本地图片并登记为工作区资产。 */
  private async uploadFiles(
    workspaceId: string,
    filePaths: string[]
  ): Promise<CanvasAsset[]> {
    const assets: CanvasAsset[] = []
    for (const filePath of filePaths) {
      const info = await stat(filePath)
      if (!info.isFile()) continue
      const mime = this.requireImageMime(filePath, info.size)
      const meta = await this.uploadBlob(
        workspaceId,
        await openAsBlob(filePath, { type: mime }),
        basename(filePath),
        mime
      )
      // 探测真实尺寸；webp/gif 等格式可能失败，失败时回退 0×0。
      let width = 0
      let height = 0
      try {
        const size = nativeImage.createFromPath(filePath).getSize()
        width = size.width
        height = size.height
      } catch {
        // 忽略尺寸探测失败
      }
      assets.push(this.toCanvasAsset(meta, width, height))
    }
    return assets
  }

  /** 把上传元数据转换为画布资产引用。 */
  private toCanvasAsset(
    meta: UploadMetaWire,
    width: number,
    height: number
  ): CanvasAsset {
    return {
      id: meta.id,
      name: meta.name,
      kind: 'image',
      uri: `weiagent-media://media/${meta.id}`,
      width,
      height,
      mime: meta.mime,
      createdAt: meta.createdAt
    }
  }

  /** 登记一个由侧车生成的工作区资产并返回画布引用。 */
  registerAsset(
    workspaceId: string,
    meta: UploadMetaWire,
    width: number,
    height: number
  ): CanvasAsset {
    this.workspaces.saveAsset(workspaceId, {
      id: meta.id,
      name: meta.name,
      mime: meta.mime,
      size: meta.size,
      kind: meta.kind,
      createdAt: meta.createdAt
    })
    return this.toCanvasAsset(meta, width, height)
  }
}
