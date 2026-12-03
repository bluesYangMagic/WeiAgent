/**
 * 把画布文档渲染成独立 HTML，供主进程的隐藏窗口截图（画布缩略图、
 * 局部重绘底图、选区蒙版）。
 *
 * 与 React 画布共用 `canvas-css` 的样式计算，尽量缩小导出与编辑视图的差异。
 * 页面自带严格 CSP：不加载脚本、不访问外部网络，只允许 data: 与
 * weiagent-media: 资源。
 */
import type { CanvasDocument, CanvasLayer } from '../domain/canvas'
import {
  imageVisual,
  layerVisual,
  maskToCss,
  shapeVisual,
  styleToCss,
  temperatureOverlay,
  textVisual
} from './canvas-css'

/** HTML 选项。 */
export interface CanvasHtmlOptions {
  /** 输出宽度（CSS px）；默认画布宽度。 */
  width?: number
  /** 输出高度（CSS px）；默认画布高度。 */
  height?: number
  /** 视口左上角（画布坐标）。 */
  offsetX?: number
  /** 视口左上角（画布坐标）。 */
  offsetY?: number
  /** 缩放比例；默认 1。 */
  scale?: number
  /** 输出背景；false 表示透明。 */
  background?: string | false
}

const PAGE_CSP =
  "default-src 'none'; img-src data: weiagent-media:; style-src 'unsafe-inline'; font-src data:;"

/** 转义 HTML 文本与属性。 */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function styleAttr(style: Record<string, string | number | undefined>): string {
  const css = styleToCss(style)
  return css ? ` style="${css}"` : ''
}

/** 渲染单个图层（含分组子层）。 */
function renderLayer(
  doc: CanvasDocument,
  layer: CanvasLayer,
  previous: CanvasLayer | undefined
): string {
  if (!layer.visible) return ''
  const visual = layerVisual(layer, previous)
  const outer = styleAttr({ ...visual, pointerEvents: 'none' })

  let inner = ''
  if (layer.type === 'group') {
    const children = doc.children[layer.id] ?? []
    inner = children
      .map((id, index) => {
        const child = doc.layers[id]
        return child ? renderLayer(doc, child, doc.layers[children[index - 1] ?? '']) : ''
      })
      .join('')
  } else if (layer.type === 'image') {
    inner = layer.assetId
      ? `<img src="weiagent-media://media/${escapeHtml(layer.assetId)}" alt=""${styleAttr(
          imageVisual(layer)
        )}/>`
      : `<div${styleAttr({ width: '100%', height: '100%', background: '#e5e7eb' })}></div>`
  } else if (layer.type === 'text') {
    inner = `<div${styleAttr(textVisual(layer))}>${escapeHtml(layer.text)}</div>`
  } else {
    inner = `<div${styleAttr(shapeVisual(layer))}></div>`
  }

  const overlay = temperatureOverlay(layer.adjustments)
  const overlayHtml = overlay
    ? `<div${styleAttr({
        position: 'absolute',
        inset: 0,
        background: overlay.color,
        opacity: overlay.opacity,
        mixBlendMode: overlay.mixBlendMode,
        pointerEvents: 'none'
      })}></div>`
    : ''

  return `<div class="layer" data-id="${escapeHtml(layer.id)}"${outer}>${inner}${overlayHtml}</div>`
}

function renderRootLayers(doc: CanvasDocument): string {
  return doc.rootOrder
    .map((id, index) => {
      const layer = doc.layers[id]
      return layer
        ? renderLayer(doc, layer, doc.layers[doc.rootOrder[index - 1] ?? ''])
        : ''
    })
    .join('')
}

/** 渲染完整画布/视口裁剪的 HTML。 */
export function renderCanvasHtml(
  doc: CanvasDocument,
  options: CanvasHtmlOptions = {}
): string {
  const width = Math.max(1, Math.round(options.width ?? doc.meta.width))
  const height = Math.max(1, Math.round(options.height ?? doc.meta.height))
  const offsetX = options.offsetX ?? 0
  const offsetY = options.offsetY ?? 0
  const scale = options.scale ?? 1
  const background =
    options.background === false ? 'transparent' : (options.background ?? 'transparent')

  const innerWidth = doc.meta.width
  const innerHeight = doc.meta.height
  const inner = `<div class="canvas"${styleAttr({
    position: 'absolute',
    left: -offsetX * scale,
    top: -offsetY * scale,
    width: innerWidth,
    height: innerHeight,
    transform: `scale(${scale})`,
    transformOrigin: '0 0'
  })}>${renderRootLayers(doc)}</div>`

  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${PAGE_CSP}"><style>html,body{margin:0;padding:0;width:${width}px;height:${height}px;background:${background};overflow:hidden}.layer{box-sizing:border-box}</style></head><body><div id="stage"${styleAttr(
    { position: 'relative', width, height, overflow: 'hidden', background }
  )}>${inner}</div></body></html>`
}

/** 蒙版渲染参数。 */
export interface MaskHtmlOptions {
  /** 输出宽度（px）。 */
  width: number
  /** 输出高度（px）。 */
  height: number
  /** 视口左上角（画布坐标）。 */
  offsetX: number
  /** 视口左上角（画布坐标）。 */
  offsetY: number
  /** 缩放比例。 */
  scale: number
  /** 羽化半径（输出 px）。 */
  feather: number
  /** 是否反转（编辑选区之外）。 */
  invert: boolean
}

/** 选区形状转成 SVG 坐标字符串。 */
function selectionPath(doc: CanvasDocument, options: MaskHtmlOptions): string | null {
  const { offsetX, offsetY, scale } = options
  const selection = doc.selection
  const points = selection.polygon
  if (points && points.length >= 3) {
    return points
      .map((point, index) => {
        const x = (point.x - offsetX) * scale
        const y = (point.y - offsetY) * scale
        return `${index === 0 ? 'M' : 'L'}${x.toFixed(2)},${y.toFixed(2)}`
      })
      .join(' ') + ' Z'
  }
  if (selection.rect) {
    const rect = selection.rect
    const x = (rect.x - offsetX) * scale
    const y = (rect.y - offsetY) * scale
    const w = rect.width * scale
    const h = rect.height * scale
    return `M${x},${y} H${x + w} V${y + h} H${x} Z`
  }
  return null
}

/**
 * 渲染选区蒙版 HTML。
 *
 * OpenAI `/images/edits` 的语义是"透明区域 = 需要重绘"，因此选区内部被挖空；
 * 反转时反过来只保留选区。
 */
export function renderMaskHtml(doc: CanvasDocument, options: MaskHtmlOptions): string {
  const path = selectionPath(doc, options)
  const { width, height, feather, invert } = options
  const filter =
    feather > 0
      ? `<defs><filter id="f" x="-20%" y="-20%" width="140%" height="140%"><feGaussianBlur stdDeviation="${feather.toFixed(2)}"/></filter></defs>`
      : ''
  const filterAttr = feather > 0 ? ' filter="url(#f)"' : ''

  // 未反转：铺满白底，再挖掉选区（evenodd 形成透明洞）。
  // 反转：只画选区为白，外部透明。
  const shape =
    path === null
      ? invert
        ? ''
        : `<rect width="${width}" height="${height}" fill="#fff"/>`
      : invert
        ? `<path d="${path}" fill="#fff"${filterAttr}/>`
        : `<path d="M0,0 H${width} V${height} H0 Z ${path}" fill="#fff" fill-rule="evenodd"${filterAttr}/>`

  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${PAGE_CSP}"><style>html,body{margin:0;padding:0;background:transparent;overflow:hidden}svg{display:block}</style></head><body><svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${filter}${shape}</svg></body></html>`
}

/** 供预览/导出使用的 HTML 包装（保留给代码预览复用同一 CSP）。 */
export function wrapPreviewHtml(body: string, background = 'transparent'): string {
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${PAGE_CSP}"><style>html,body{margin:0;padding:0;background:${background};overflow:hidden}</style></head><body>${body}</body></html>`
}

/** 蒙版 CSS 值（供画布调试与测试复用）。 */
export function maskCssFor(layer: CanvasLayer): string | null {
  return layer.mask ? maskToCss(layer.mask) : null
}
