/**
 * 画布导出：把工作区画布渲染成 PNG/JPG 并交给用户保存。
 *
 * 渲染由 PreviewService 的隐藏窗口完成，这里只负责选区裁剪、倍率/格式
 * 计算、文件名与保存对话框。保存函数可注入，便于单测。
 */
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { app, dialog, type BrowserWindow } from 'electron'
import type { CanvasDocument, CanvasRect } from '@shared/domain/canvas'
import type {
  WorkspaceExportInput,
  WorkspaceExportResult
} from '@shared/domain/workspace'
import {
  assertWorldCoords,
  boundsOfLayers,
  descendantIds,
  selectedLayerIds,
  selectionBounds
} from '@shared/lib/canvas-ops'
import { planCanvasExport } from '@shared/lib/canvas-export-plan'
import type { WorkspaceRepository } from '../repositories/workspace.repo'
import type { PreviewService } from './preview.service'
import { sanitizeTextFileName } from './text-file'

/** 保存图片的输入。 */
export interface SaveImageInput {
  window: BrowserWindow | null
  suggestedName: string
  mime: string
  buffer: Buffer
}

/** 可注入的保存函数（测试用）。 */
export type SaveImage = (input: SaveImageInput) => Promise<{
  saved: boolean
  path?: string
}>

/** 默认保存：系统保存对话框 + 写文件。 */
const defaultSaveImage: SaveImage = async ({
  window,
  suggestedName,
  mime,
  buffer
}) => {
  const options: Electron.SaveDialogOptions = {
    title: '导出画布',
    defaultPath: join(app.getPath('downloads'), suggestedName),
    filters:
      mime === 'image/jpeg'
        ? [{ name: 'JPEG 图片', extensions: ['jpg', 'jpeg'] }]
        : [{ name: 'PNG 图片', extensions: ['png'] }],
    properties: ['showOverwriteConfirmation']
  }
  const result = window
    ? await dialog.showSaveDialog(window, options)
    : await dialog.showSaveDialog(options)
  if (result.canceled || !result.filePath) return { saved: false }
  await writeFile(result.filePath, buffer)
  return { saved: true, path: result.filePath }
}

/** 选中图层的描边/阴影外扩。 */
function effectPadding(doc: CanvasDocument, roots: string[]): number {
  let padding = 0
  const ids = roots.flatMap((id) => descendantIds(doc, id))
  for (const id of ids) {
    const layer = doc.layers[id]
    if (!layer) continue
    if (layer.type === 'shape' && layer.strokeWidth > 0) {
      padding = Math.max(padding, layer.strokeWidth / 2)
    }
    if (layer.shadow) {
      padding = Math.max(
        padding,
        Math.abs(layer.shadow.x) +
          Math.abs(layer.shadow.y) +
          layer.shadow.blur +
          Math.max(0, layer.shadow.spread)
      )
    }
  }
  return Math.ceil(padding) + (padding > 0 ? 2 : 0)
}

/** 画布导出服务。 */
export class CanvasExportService {
  constructor(
    private readonly workspaces: WorkspaceRepository,
    private readonly previews: PreviewService,
    private readonly saveImage: SaveImage = defaultSaveImage
  ) {}

  /** 导出画布或选区；取消保存时返回 `{ saved: false }`。 */
  async exportCanvas(
    window: BrowserWindow | null,
    input: WorkspaceExportInput
  ): Promise<WorkspaceExportResult> {
    const workspace = this.workspaces.get(input.workspaceId)
    if (!workspace) throw new Error('工作区不存在')
    if (workspace.kind !== 'canvas') throw new Error('当前不是画布工作区')

    const doc = workspace.canvas
    let selectionBox: CanvasRect | null = null
    let roots: string[] = []
    if (input.selectionOnly) {
      roots = selectedLayerIds(doc)
      if (roots.length > 0) {
        assertWorldCoords(doc, roots)
        selectionBox = boundsOfLayers(doc, roots)
      }
      // 没有图层选择时退回局部重绘的矩形/多边形包围盒。
      selectionBox ??= selectionBounds(doc.selection)
      if (!selectionBox) throw new Error('请先选择图层或区域')
    }

    const plan = planCanvasExport(doc, {
      format: input.format,
      scale: input.scale,
      quality: input.quality,
      transparent: input.transparent,
      selectionOnly: input.selectionOnly,
      selectionBox,
      rectSelection: selectionBounds(doc.selection),
      padding: roots.length > 0 ? effectPadding(doc, roots) : 0
    })
    if (!plan) throw new Error('请先选择图层或区域')

    const capture = await this.previews.captureCanvasBuffer(doc, {
      width: plan.outputWidth,
      height: plan.outputHeight,
      offsetX: plan.clip.x,
      offsetY: plan.clip.y,
      scale: plan.effectiveScale,
      transparent: plan.transparent,
      format: plan.format,
      quality: plan.quality
    })

    const requested = (input.fileName ?? workspace.title).replace(/\.(png|jpe?g)$/i, '')
    const baseName = sanitizeTextFileName(requested, 'design')
    const saved = await this.saveImage({
      window,
      suggestedName: `${baseName}${plan.extension}`,
      mime: capture.mime,
      buffer: capture.buffer
    })

    return {
      saved: saved.saved,
      ...(saved.path ? { path: saved.path } : {}),
      ...(saved.saved
        ? {
            width: capture.width,
            height: capture.height,
            scale: plan.effectiveScale
          }
        : {})
    }
  }
}
