/**
 * 画布导出的纯计算。
 *
 * 主进程用这里的裁剪/倍率计算来驱动隐藏窗口截图；渲染层用它展示预估
 * 尺寸。把 4096 上限放在共享层，避免主进程与 UI 出现两套限制。
 */
import type { CanvasRect, CanvasDocument } from '../domain/canvas'

/** 单次截图的最大物理边长（与隐藏窗口限制一致）。 */
export const MAX_EXPORT_DIMENSION = 4096

/** 导出格式。 */
export type CanvasExportFormat = 'png' | 'jpeg'

/** 导出请求。 */
export interface CanvasExportInput {
  format: CanvasExportFormat
  /** 期望倍率；超过 4096 会自动降低有效倍率。 */
  scale: number
  /** JPG 质量 1..100。 */
  quality?: number
  /** 仅 PNG 生效。 */
  transparent?: boolean
  /** 仅导出选中图层/区域。 */
  selectionOnly?: boolean
  /** 选中图层的世界包围盒；没有图层选择时用 rectSelection。 */
  selectionBox?: CanvasRect | null
  /** 局部重绘的区域选区。 */
  rectSelection?: CanvasRect | null
  /** 描边/阴影外扩（画布像素）。 */
  padding?: number
}

/** 计算结果。 */
export interface CanvasExportPlan {
  format: CanvasExportFormat
  mime: string
  extension: '.png' | '.jpg'
  quality: number
  /** 画布坐标中的裁剪区域（已含外扩并夹在画布内）。 */
  clip: CanvasRect
  /** 实际输出像素。 */
  outputWidth: number
  outputHeight: number
  /** 实际使用的倍率（可能因 4096 上限被降低）。 */
  effectiveScale: number
  transparent: boolean
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function fullRect(doc: CanvasDocument): CanvasRect {
  return { x: 0, y: 0, width: doc.meta.width, height: doc.meta.height }
}

/**
 * 计算导出裁剪与输出尺寸。
 *
 * 没有选区时导出整页；`selectionOnly` 且没有任何选择时返回 null，由调用
 * 方给出可操作提示。
 */
export function planCanvasExport(
  doc: CanvasDocument,
  input: CanvasExportInput
): CanvasExportPlan | null {
  const base = input.selectionOnly
    ? (input.selectionBox ?? input.rectSelection ?? null)
    : fullRect(doc)
  if (!base || base.width <= 0 || base.height <= 0) return null

  // 描边/阴影可能超出包围盒，向外扩并夹在画布内。
  const padding = Math.max(0, input.padding ?? 0)
  const left = clamp(base.x - padding, 0, doc.meta.width)
  const top = clamp(base.y - padding, 0, doc.meta.height)
  const right = clamp(base.x + base.width + padding, 0, doc.meta.width)
  const bottom = clamp(base.y + base.height + padding, 0, doc.meta.height)
  const clip: CanvasRect = {
    x: left,
    y: top,
    width: Math.max(1, right - left),
    height: Math.max(1, bottom - top)
  }

  const requested = clamp(Number.isFinite(input.scale) ? input.scale : 1, 0.1, 4)
  const limit = MAX_EXPORT_DIMENSION / Math.max(clip.width, clip.height)
  const effectiveScale = Math.min(requested, limit)
  const outputWidth = Math.max(
    1,
    Math.round(clip.width * effectiveScale)
  )
  const outputHeight = Math.max(
    1,
    Math.round(clip.height * effectiveScale)
  )

  const format = input.format === 'jpeg' ? 'jpeg' : 'png'
  return {
    format,
    mime: format === 'jpeg' ? 'image/jpeg' : 'image/png',
    extension: format === 'jpeg' ? '.jpg' : '.png',
    quality: clamp(Math.round(input.quality ?? 90), 1, 100),
    clip,
    outputWidth,
    outputHeight,
    effectiveScale,
    transparent: format === 'png' && input.transparent === true
  }
}
