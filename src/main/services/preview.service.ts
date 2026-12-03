/**
 * 隐藏窗口截图。
 *
 * 用途：画布缩略图（视觉自检）、局部重绘的底图、选区蒙版、代码预览截图。
 * 每次截图创建一个不可见窗口并在结束后立即销毁，避免常驻窗口影响 macOS
 * 的 Dock 激活判断。
 */
import { BrowserWindow } from 'electron'
import type { CanvasDocument } from '@shared/domain/canvas'
import { renderCanvasHtml, renderMaskHtml } from '@shared/lib/canvas-html'
import { MAX_EXPORT_DIMENSION } from '@shared/lib/canvas-export-plan'
import type { PreviewResult } from '@shared/domain/workspace'

/** HTML 体积上限。 */
const MAX_HTML_BYTES = 4 * 1024 * 1024

/** 捕获输出（Buffer 不跨 IPC）。 */
export interface CaptureBufferResult {
  buffer: Buffer
  mime: string
  width: number
  height: number
}

/** 画布截图的选项。 */
export interface CanvasCaptureOptions {
  /** 输出宽度；默认画布宽度（并自动缩放）。 */
  width?: number
  height?: number
  offsetX?: number
  offsetY?: number
  scale?: number
  /** 透明背景；默认使用画布背景色。仅 PNG 生效。 */
  transparent?: boolean
  /** 最大宽度/高度（缩略图用）。 */
  maxWidth?: number
  maxHeight?: number
  /** 导出格式；默认 PNG。 */
  format?: 'png' | 'jpeg'
  /** JPEG 质量 1..100。 */
  quality?: number
}

/** 蒙版截图选项。 */
export interface MaskCaptureOptions {
  width: number
  height: number
  offsetX: number
  offsetY: number
  scale: number
  feather: number
  invert: boolean
}

/** 预览服务。 */
export class PreviewService {
  /** 把一段 HTML 渲染成 PNG data URL。 */
  async captureHtml(
    html: string,
    width: number,
    height: number,
    transparent = false
  ): Promise<PreviewResult> {
    const result = await this.renderImage(html, width, height, transparent)
    return {
      image: `data:image/png;base64,${result.buffer.toString('base64')}`,
      width: result.width,
      height: result.height
    }
  }

  /**
   * 渲染 HTML 并返回 Buffer；导出用，避免大图 data URL 跨 IPC。
   *
   * 隐藏窗口的 CSS 尺寸先钳制到 4096（否则 capturePage 会截断而不是缩放），
   * 捕获后按目标尺寸归一化，消除 Retina 的 2× 偏差。
   */
  private async renderImage(
    html: string,
    width: number,
    height: number,
    transparent: boolean,
    format: 'png' | 'jpeg' = 'png',
    quality = 90
  ): Promise<CaptureBufferResult> {
    const w = Math.max(1, Math.min(MAX_EXPORT_DIMENSION, Math.round(width)))
    const h = Math.max(1, Math.min(MAX_EXPORT_DIMENSION, Math.round(height)))
    if (Buffer.byteLength(html, 'utf8') > MAX_HTML_BYTES) {
      throw new Error('预览内容过大')
    }
    const opaque = format === 'jpeg' ? true : !transparent

    const window = new BrowserWindow({
      show: false,
      width: w,
      height: h,
      useContentSize: true,
      transparent: !opaque,
      backgroundColor: opaque ? '#ffffff' : '#00000000',
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        webviewTag: false,
        spellcheck: false,
        backgroundThrottling: false
      }
    })
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    window.webContents.on('will-navigate', (event) => event.preventDefault())
    try {
      const dataUrl = `data:text/html;base64,${Buffer.from(html, 'utf8').toString('base64')}`
      await window.loadURL(dataUrl)
      // 等字体与所有图片解码完成，最多 3 秒。
      await window.webContents
        .executeJavaScript(
          `Promise.race([
             Promise.all([
               document.fonts.ready,
               ...[...document.images].map((image) =>
                 image.decode().catch(() => undefined)
               )
             ]),
             new Promise((resolve) => setTimeout(resolve, 3000))
           ])`,
          true
        )
        .catch(() => undefined)
      await new Promise((resolve) => setTimeout(resolve, 60))

      let image = await window.webContents.capturePage()
      if (image.isEmpty()) {
        await new Promise((resolve) => setTimeout(resolve, 250))
        image = await window.webContents.capturePage()
      }
      if (image.isEmpty()) throw new Error('预览渲染失败，请重试')
      const size = image.getSize()
      if (size.width !== w || size.height !== h) {
        image = image.resize({ width: w, height: h, quality: 'best' })
      }
      const buffer =
        format === 'jpeg'
          ? image.toJPEG(Math.min(100, Math.max(1, Math.round(quality))))
          : image.toPNG()
      return {
        buffer,
        mime: format === 'jpeg' ? 'image/jpeg' : 'image/png',
        width: w,
        height: h
      }
    } finally {
      window.destroy()
    }
  }

  /** 画布整体/区域截图（Buffer，导出用）。 */
  async captureCanvasBuffer(
    doc: CanvasDocument,
    options: CanvasCaptureOptions = {}
  ): Promise<CaptureBufferResult> {
    const maxWidth = options.maxWidth ?? options.width ?? doc.meta.width
    const maxHeight = options.maxHeight ?? options.height ?? doc.meta.height
    const scale =
      options.scale ??
      Math.min(1, maxWidth / doc.meta.width, maxHeight / doc.meta.height)
    const width = Math.max(
      1,
      Math.min(
        MAX_EXPORT_DIMENSION,
        options.width ?? Math.round(doc.meta.width * scale)
      )
    )
    const height = Math.max(
      1,
      Math.min(
        MAX_EXPORT_DIMENSION,
        options.height ?? Math.round(doc.meta.height * scale)
      )
    )
    const format = options.format ?? 'png'
    const transparent = format === 'png' && options.transparent === true
    const html = renderCanvasHtml(doc, {
      width,
      height,
      offsetX: options.offsetX,
      offsetY: options.offsetY,
      scale,
      background: transparent ? false : doc.meta.background
    })
    return this.renderImage(html, width, height, transparent, format, options.quality)
  }

  /** 画布整体/区域截图。 */
  async captureCanvas(
    doc: CanvasDocument,
    options: CanvasCaptureOptions = {}
  ): Promise<PreviewResult> {
    const maxWidth = options.maxWidth ?? options.width ?? doc.meta.width
    const maxHeight = options.maxHeight ?? options.height ?? doc.meta.height
    const scale =
      options.scale ??
      Math.min(1, maxWidth / doc.meta.width, maxHeight / doc.meta.height)
    const width = options.width ?? Math.round(doc.meta.width * scale)
    const height = options.height ?? Math.round(doc.meta.height * scale)
    const html = renderCanvasHtml(doc, {
      width,
      height,
      offsetX: options.offsetX,
      offsetY: options.offsetY,
      scale,
      background: options.transparent ? false : doc.meta.background
    })
    return this.captureHtml(html, width, height, Boolean(options.transparent))
  }

  /** 局部重绘的底图（不透明）。 */
  async captureRegion(
    doc: CanvasDocument,
    options: { width: number; height: number; offsetX: number; offsetY: number; scale: number }
  ): Promise<PreviewResult> {
    const html = renderCanvasHtml(doc, {
      width: options.width,
      height: options.height,
      offsetX: options.offsetX,
      offsetY: options.offsetY,
      scale: options.scale,
      background: doc.meta.background
    })
    return this.captureHtml(html, options.width, options.height, false)
  }

  /** 选区蒙版：透明区域 = 需要重绘。 */
  async captureMask(doc: CanvasDocument, options: MaskCaptureOptions): Promise<PreviewResult> {
    const html = renderMaskHtml(doc, {
      width: options.width,
      height: options.height,
      offsetX: options.offsetX,
      offsetY: options.offsetY,
      scale: options.scale,
      feather: options.feather,
      invert: options.invert
    })
    return this.captureHtml(html, options.width, options.height, true)
  }
}

/** 把 PNG data URL 解成 Buffer；供 multipart 上传。 */
export function dataUrlToBuffer(dataUrl: string): Buffer {
  const comma = dataUrl.indexOf(',')
  if (comma < 0) throw new Error('无效的图片数据')
  return Buffer.from(dataUrl.slice(comma + 1), 'base64')
}
