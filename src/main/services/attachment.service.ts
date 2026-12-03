/**
 * 附件上传服务。
 *
 * 两条入口：原生文件选择器（图片/文档/视频）与粘贴/拖拽（仅图片/视频）。
 * 文件字节经主进程转发给侧车预处理，返回的元数据写入本地仓储。
 */
import { openAsBlob } from 'node:fs'
import { stat } from 'node:fs/promises'
import { basename, extname } from 'node:path'
import { dialog, type BrowserWindow } from 'electron'
import type { AttachmentKind, AttachmentMeta } from '@shared/domain/attachment'
import { LIMITS } from '@shared/constants/limits'
import { classifyPastedMedia } from '@shared/lib/attachment'
import type { AttachmentPickInput, AttachmentUploadInput } from '@shared/ipc/api'
import type { ApiProxy } from './api-proxy'
import type { AttachmentRepository } from '../repositories/attachment.repo'

/** 原生文件选择器的扩展名过滤；文档列表需与侧车的文档白名单保持一致。 */
const FILTERS: Record<AttachmentKind, Electron.FileFilter[]> = {
  image: [{ name: '图片', extensions: ['jpg', 'jpeg', 'png', 'webp', 'gif'] }],
  document: [
    {
      name: '文档',
      extensions: ['pdf', 'docx', 'doc', 'txt', 'md', 'csv', 'json', 'xlsx', 'xls', 'pptx', 'ppt']
    }
  ],
  video: [{ name: '视频', extensions: ['mp4', 'mov', 'webm'] }]
}

/** 扩展名 → MIME；未列出的扩展名会被拒绝，因此这张表同时是白名单。 */
const MIME_BY_EXT: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.doc': 'application/msword',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.xls': 'application/vnd.ms-excel',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm'
}

/** 各类附件的大小上限；粘贴通道的视频另有更严格的上限。 */
const MAX_BYTES: Record<AttachmentKind, number> = {
  image: LIMITS.maxImageBytes,
  document: LIMITS.maxDocumentBytes,
  video: LIMITS.maxVideoBytes
}

/** 附件上传的入口。 */
export class AttachmentService {
  constructor(
    private readonly api: ApiProxy,
    private readonly repository: AttachmentRepository,
    private readonly getWindow: () => BrowserWindow | null
  ) {}

  /**
   * 打开原生选择器并逐个上传。
   *
   * 任一文件校验失败会立即抛错（已上传的文件保留），避免用户以为全部成功。
   */
  async pickAndUpload(input: AttachmentPickInput): Promise<AttachmentMeta[]> {
    const window = this.getWindow()
    const options: Electron.OpenDialogOptions = {
      title: input.kind === 'image' ? '选择图片' : input.kind === 'document' ? '选择文档' : '选择视频',
      properties: input.multiple ? ['openFile', 'multiSelections'] : ['openFile'],
      filters: FILTERS[input.kind]
    }
    // 有窗口时挂为模态对话框，避免被主窗口盖住。
    const result = window
      ? await dialog.showOpenDialog(window, options)
      : await dialog.showOpenDialog(options)
    if (result.canceled || result.filePaths.length === 0) return []

    const metas: AttachmentMeta[] = []
    for (const filePath of result.filePaths) {
      const info = await stat(filePath)
      if (!info.isFile()) continue
      if (info.size > MAX_BYTES[input.kind]) {
        throw new Error(
          `文件「${basename(filePath)}」超出大小上限（${Math.round(MAX_BYTES[input.kind] / 1024 / 1024)}MB）`
        )
      }
      const mime = MIME_BY_EXT[extname(filePath).toLowerCase()]
      if (!mime) throw new Error(`不支持的文件类型：${basename(filePath)}`)

      const form = new FormData()
      form.append('conversation_id', input.conversationId)
      form.append('kind', input.kind)
      // 以流式 Blob 上传，避免把大视频整体读入内存。
      const blob = await openAsBlob(filePath, { type: mime })
      form.append('file', blob, basename(filePath))

      const meta = await this.api.upload<AttachmentMeta>('/v1/uploads', form)
      this.repository.save(input.conversationId, meta)
      metas.push(meta)
    }
    return metas
  }

  /** 上传剪贴板/拖拽数据；仅接受图片与视频。 */
  async uploadPasted(input: AttachmentUploadInput): Promise<AttachmentMeta> {
    // 渲染进程也做过识别，但主进程必须重做：否则被攻陷的渲染进程可以
    // 谎报 MIME，通过粘贴通道上传任意文档。
    const media = classifyPastedMedia(input.name, input.mime)
    if (!media) throw new Error('仅支持粘贴图片或视频')

    const bytes =
      input.data instanceof Uint8Array ? input.data : new Uint8Array(input.data)
    if (bytes.byteLength === 0) throw new Error('粘贴的文件为空')

    // 粘贴视频的限制更小，因为数据已经经过一次 IPC 复制。
    const maxBytes =
      media.kind === 'image' ? LIMITS.maxImageBytes : LIMITS.maxPastedVideoBytes
    if (bytes.byteLength > maxBytes) {
      throw new Error(
        `文件「${media.name}」超出大小上限（${Math.round(maxBytes / 1024 / 1024)}MB）`
      )
    }

    const form = new FormData()
    form.append('conversation_id', input.conversationId)
    form.append('kind', media.kind)
    // 把视图复制成独立 ArrayBuffer，避免 Blob 继承原缓冲的 byteOffset。
    const buffer = bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength
    ) as ArrayBuffer
    form.append('file', new Blob([buffer], { type: media.mime }), media.name)

    const meta = await this.api.upload<AttachmentMeta>('/v1/uploads', form)
    this.repository.save(input.conversationId, meta)
    return meta
  }
}
