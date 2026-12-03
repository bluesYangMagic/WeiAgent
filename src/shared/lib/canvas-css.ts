/**
 * 把画布图层映射为 CSS。
 *
 * React 画布与主进程的 HTML 导出共用这里的计算，避免两套渲染语义。
 * 输出为 camelCase 的普通对象：渲染层直接当 `CSSProperties` 用，
 * 导出层再转成 kebab-case 字符串。
 */
import type {
  CanvasAdjustments,
  CanvasImageLayer,
  CanvasLayer,
  CanvasMask,
  CanvasShapeLayer,
  CanvasTextLayer
} from '../domain/canvas'

/** 图层几何/合成样式（camelCase）。 */
export interface LayerVisual {
  position: 'absolute'
  left: number
  top: number
  width: number
  height: number
  transform: string
  transformOrigin: string
  opacity: number
  mixBlendMode: string
  filter: string
  isolation?: 'isolate'
  clipPath?: string
  maskImage?: string
  WebkitMaskImage?: string
  maskSize?: string
  WebkitMaskSize?: string
  maskRepeat?: string
  WebkitMaskRepeat?: string
}

/** 调色 → CSS filter；曝光折入 brightness，色温单独用叠加层表达。 */
export function adjustmentsToFilter(adjustments: CanvasAdjustments): string {
  const parts: string[] = []
  // 曝光以 ±5 EV 映射到 brightness 乘数。
  const exposure = Math.pow(2, (adjustments.exposure / 100) * 5)
  const brightness = Math.max(0, 1 + adjustments.brightness / 100) * exposure
  if (Math.abs(brightness - 1) > 0.005) parts.push(`brightness(${brightness.toFixed(3)})`)

  const contrast = 1 + adjustments.contrast / 100
  if (Math.abs(contrast - 1) > 0.005) parts.push(`contrast(${contrast.toFixed(3)})`)

  const saturation = Math.max(0, 1 + adjustments.saturation / 100)
  if (Math.abs(saturation - 1) > 0.005) parts.push(`saturate(${saturation.toFixed(3)})`)

  if (Math.abs(adjustments.hue) > 0.01) {
    parts.push(`hue-rotate(${adjustments.hue.toFixed(1)}deg)`)
  }
  if (adjustments.blur > 0.01) parts.push(`blur(${adjustments.blur.toFixed(1)}px)`)
  return parts.length > 0 ? parts.join(' ') : 'none'
}

/** 色温叠加层（CSS 无法直接表达色温，用 soft-light 近似）。 */
export interface TemperatureOverlay {
  color: string
  opacity: number
  mixBlendMode: 'soft-light'
}

/** 返回色温叠加层；中性时返回 null。 */
export function temperatureOverlay(adjustments: CanvasAdjustments): TemperatureOverlay | null {
  const value = adjustments.temperature
  if (Math.abs(value) < 0.5) return null
  return {
    color: value > 0 ? '#ff8a3d' : '#4da3ff',
    // 最多 25% 不透明度，避免把画面压死。
    opacity: Math.min(0.25, Math.abs(value) / 400),
    mixBlendMode: 'soft-light'
  }
}

/** SVG data URL 编码（供 `mask-image` 使用）。 */
function svgDataUrl(svg: string): string {
  return `url("data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}")`
}

/** 把蒙版转成 `mask-image` 值。 */
export function maskToCss(mask: CanvasMask): string | null {
  if (!mask.enabled) return null
  const visible = 'rgba(0,0,0,1)'
  const hidden = 'rgba(0,0,0,0)'
  const from = mask.invert ? hidden : visible
  const to = mask.invert ? visible : hidden
  const start = Math.round(mask.start * 100)
  const end = Math.round(mask.end * 100)

  if (mask.kind === 'linear') {
    return `linear-gradient(${mask.angle}deg, ${from} ${start}%, ${to} ${end}%)`
  }
  if (mask.kind === 'radial') {
    return `radial-gradient(circle at 50% 50%, ${from} ${start}%, ${to} ${end}%)`
  }
  if (mask.kind === 'asset' && mask.assetId) {
    return `url("weiagent-media://media/${mask.assetId}")`
  }
  const points = mask.points ?? []
  if (points.length < 3) return null
  const polygon = points.map((point) => `${point.x},${point.y}`).join(' ')
  const width = Math.max(1, ...points.map((point) => point.x))
  const height = Math.max(1, ...points.map((point) => point.y))
  const feathered = Math.max(0, mask.feather)
  // 白色区域可见；invert 时先铺满白底再挖掉多边形。
  const shape = `<polygon points="${polygon}" fill="${mask.invert ? 'black' : 'white'}"/>`
  const body = mask.invert
    ? `<rect width="100%" height="100%" fill="white"/>${shape}`
    : shape
  const filter = feathered > 0 ? `<filter id="f"><feGaussianBlur stdDeviation="${feathered}"/></filter>` : ''
  const filterAttr = feathered > 0 ? ' filter="url(#f)"' : ''
  return svgDataUrl(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${filter}<g${filterAttr}>${body}</g></svg>`
  )
}

/**
 * 剪贴蒙版的近似：把当前层裁剪到紧邻下层包围盒的交集。
 *
 * 真正的 Photoshop 剪贴蒙版按下一层的 alpha 裁剪；DOM 无法引用另一层的
 * 渲染结果，因此这里只做 bbox 近似，文档中已注明差异。
 */
export function clippingClipPath(
  layer: CanvasLayer,
  previous: CanvasLayer | undefined
): string | undefined {
  if (!layer.clippingMask || !previous) return undefined
  const a = layer.transform
  const b = previous.transform
  const left = Math.max(0, b.x - a.x)
  const top = Math.max(0, b.y - a.y)
  const right = Math.max(0, a.x + a.width - (b.x + b.width))
  const bottom = Math.max(0, a.y + a.height - (b.y + b.height))
  if (left === 0 && top === 0 && right === 0 && bottom === 0) return undefined
  return `inset(${top.toFixed(1)}px ${right.toFixed(1)}px ${bottom.toFixed(1)}px ${left.toFixed(1)}px)`
}

/** 图层的基础视觉样式。 */
export function layerVisual(layer: CanvasLayer, previous?: CanvasLayer): LayerVisual {
  const mask = layer.mask ? maskToCss(layer.mask) : null
  const visual: LayerVisual = {
    position: 'absolute',
    left: layer.transform.x,
    top: layer.transform.y,
    width: layer.transform.width,
    height: layer.transform.height,
    transform: `rotate(${layer.transform.rotation}deg) scale(${layer.transform.scaleX}, ${layer.transform.scaleY})`,
    transformOrigin: '50% 50%',
    opacity: layer.opacity,
    mixBlendMode: layer.blendMode,
    filter: adjustmentsToFilter(layer.adjustments)
  }
  if (layer.type === 'group') visual.isolation = 'isolate'
  const clip = clippingClipPath(layer, previous)
  if (clip) visual.clipPath = clip
  if (mask) {
    visual.maskImage = mask
    visual.WebkitMaskImage = mask
    visual.maskSize = '100% 100%'
    visual.WebkitMaskSize = '100% 100%'
    visual.maskRepeat = 'no-repeat'
    visual.WebkitMaskRepeat = 'no-repeat'
  }
  return visual
}

/**
 * 图层投影 CSS。
 *
 * 阴影必须落在实际绘制的元素上：形状的圆角/椭圆在内部元素，放在外层会
 * 变成方形阴影。文字用 `text-shadow`（CSS 无 spread），组本期不渲染。
 */
export function shadowCss(layer: CanvasLayer): Record<string, string> {
  const shadow = layer.shadow
  if (!shadow) return {}
  if (layer.type === 'text') {
    return {
      textShadow: `${shadow.x}px ${shadow.y}px ${shadow.blur}px ${shadow.color}`
    }
  }
  if (layer.type === 'group') return {}
  return {
    boxShadow: `${shadow.x}px ${shadow.y}px ${shadow.blur}px ${shadow.spread}px ${shadow.color}`
  }
}

/** 文本图层的排版样式。 */
export function textVisual(layer: CanvasTextLayer): Record<string, string | number> {
  return {
    ...shadowCss(layer),
    fontFamily: layer.fontFamily,
    fontSize: layer.fontSize,
    fontWeight: layer.fontWeight,
    color: layer.color,
    textAlign: layer.align,
    lineHeight: layer.lineHeight,
    letterSpacing: layer.letterSpacing,
    whiteSpace: 'pre-wrap',
    overflow: 'hidden',
    width: '100%',
    height: '100%',
    display: 'flex',
    alignItems: 'flex-start',
    justifyContent:
      layer.align === 'center' ? 'center' : layer.align === 'right' ? 'flex-end' : 'flex-start'
  }
}

/** 形状图层的填充/描边样式。 */
export function shapeVisual(layer: CanvasShapeLayer): Record<string, string | number> {
  const style: Record<string, string | number> = {
    ...shadowCss(layer),
    width: '100%',
    height: '100%',
    background: layer.shape === 'line' ? 'transparent' : layer.fill,
    borderRadius: layer.shape === 'ellipse' ? '50%' : layer.radius,
    boxSizing: 'border-box'
  }
  if (layer.strokeWidth > 0 && layer.stroke !== 'transparent') {
    style.border = `${layer.strokeWidth}px solid ${layer.stroke}`
  }
  return style
}

/** 图片图层的适配方式。 */
export function imageVisual(layer: CanvasImageLayer): Record<string, string | number> {
  return {
    ...shadowCss(layer),
    width: '100%',
    height: '100%',
    objectFit: 'cover',
    display: 'block',
    userSelect: 'none',
    pointerEvents: 'none',
    ...(layer.assetId ? {} : { background: '#e5e7eb' })
  }
}

/**
 * 无单位属性；其余数值属性按 px 序列化。
 *
 * React 会给数值样式自动补 px，但 HTML 导出是纯字符串拼接，必须自己补，
 * 否则 `width:1280` 这类声明在标准模式下无效，导出的画布会整体塌陷。
 */
const UNITLESS_CSS_PROPERTIES = new Set([
  'opacity',
  'fontWeight',
  'lineHeight',
  'zIndex',
  'flexGrow',
  'flexShrink',
  'order'
])

/** camelCase 样式对象 → kebab-case 字符串（HTML 导出用）。 */
export function styleToCss(style: Record<string, string | number | undefined>): string {
  return Object.entries(style)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => {
      const cssKey = key.replace(/[A-Z]/g, (char) => `-${char.toLowerCase()}`)
      const cssValue =
        typeof value === 'number' && !UNITLESS_CSS_PROPERTIES.has(key)
          ? `${value}px`
          : String(value)
      return `${cssKey}:${cssValue}`
    })
    .join(';')
}
