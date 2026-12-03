/**
 * 分层设计画布的文档模型。
 *
 * 画布文档只保存声明式参数与资产引用，不内联像素：
 * - `assets` 按 ID 引用侧车上传/生成的原图（`weiagent-media://media/<id>`）；
 * - `layers` 是扁平字典，`rootOrder` / `children` 只保存 ID 顺序，保证排序与查找高效；
 * - `adjustments` / `mask` / `blendMode` / `clippingMask` 均为非破坏性参数。
 *
 * 文档在渲染层编辑、在主进程持久化并由 AI 工具修改，因此这里同时导出
 * zod 校验与默认值工厂，供两侧复用。
 */
import { z } from 'zod'

/** 支持的混合模式（与 CSS `mix-blend-mode` 对齐）。 */
export const BLEND_MODES = [
  'normal',
  'multiply',
  'screen',
  'overlay',
  'darken',
  'lighten',
  'color-dodge',
  'color-burn',
  'hard-light',
  'soft-light',
  'difference',
  'exclusion',
  'hue',
  'saturation',
  'color',
  'luminosity'
] as const
export type BlendMode = (typeof BLEND_MODES)[number]

/** 色彩空间。 */
export type CanvasColorSpace = 'srgb' | 'display-p3'

/** 画布元信息。 */
export interface CanvasMeta {
  /** 画布宽度（设计像素）。 */
  width: number
  /** 画布高度（设计像素）。 */
  height: number
  /** 输出 DPI，仅作元数据。 */
  dpi: number
  /** 色彩空间。 */
  colorSpace: CanvasColorSpace
  /** 背景色（CSS 颜色）。 */
  background: string
}

/** 矩形。 */
export interface CanvasRect {
  x: number
  y: number
  width: number
  height: number
}

/** 多边形顶点。 */
export interface CanvasPoint {
  x: number
  y: number
}

/** 当前选区；`rect` 与 `polygon` 二选一。 */
export interface CanvasSelection {
  /** 活动图层 ID；无选中时为 null。 */
  layerId: string | null
  /** 多选图层；为空/缺省时由 `layerId` 表示单选。 */
  layerIds?: string[]
  /** 矩形选区（画布坐标）。 */
  rect?: CanvasRect
  /** 多边形/套索选区。 */
  polygon?: CanvasPoint[]
  /** 羽化半径（像素）。 */
  feather: number
}

/** 图层投影；文字忽略 spread。 */
export interface CanvasShadow {
  x: number
  y: number
  blur: number
  spread: number
  color: string
}

/** 非破坏性调色参数。 */
export interface CanvasAdjustments {
  /** 亮度，-100..100。 */
  brightness: number
  /** 对比度，-100..100。 */
  contrast: number
  /** 饱和度，-100..100。 */
  saturation: number
  /** 色相旋转，-180..180。 */
  hue: number
  /** 色温，-100（冷）..100（暖）。 */
  temperature: number
  /** 曝光，-100..100（映射为 EV）。 */
  exposure: number
  /** 模糊半径，0..50。 */
  blur: number
}

/** 蒙版类型。 */
export type MaskKind = 'linear' | 'radial' | 'polygon' | 'asset'

/** 非破坏性蒙版。 */
export interface CanvasMask {
  kind: MaskKind
  /** 线性渐变角度（度）；多数类型忽略。 */
  angle: number
  /** 渐变起点，0..1。 */
  start: number
  /** 渐变终点，0..1。 */
  end: number
  /** 多边形蒙版的顶点（画布坐标）。 */
  points?: CanvasPoint[]
  /** 位图蒙版的资产 ID。 */
  assetId?: string
  /** 是否反转。 */
  invert: boolean
  /** 羽化半径（像素）。 */
  feather: number
  /** 是否启用。 */
  enabled: boolean
}

/** 图层几何变换。 */
export interface CanvasTransform {
  x: number
  y: number
  width: number
  height: number
  /** 旋转角度（度）。 */
  rotation: number
  scaleX: number
  scaleY: number
}

/** 所有图层共有的字段。 */
export interface CanvasBaseLayer {
  id: string
  name: string
  type: 'image' | 'text' | 'shape' | 'group'
  parentId: string | null
  visible: boolean
  locked: boolean
  /** 不透明度，0..1。 */
  opacity: number
  blendMode: BlendMode
  transform: CanvasTransform
  /** 是否作为下一层的剪贴蒙版。 */
  clippingMask: boolean
  mask?: CanvasMask
  /** 投影（可选，旧文档没有该字段）。 */
  shadow?: CanvasShadow
  adjustments: CanvasAdjustments
}

/** 图片图层。 */
export interface CanvasImageLayer extends CanvasBaseLayer {
  type: 'image'
  /** 资产 ID（同时是 `weiagent-media://media/<id>` 的路径段）。 */
  assetId: string
}

/** 文本图层。 */
export interface CanvasTextLayer extends CanvasBaseLayer {
  type: 'text'
  text: string
  fontFamily: string
  fontSize: number
  fontWeight: number
  color: string
  align: 'left' | 'center' | 'right'
  lineHeight: number
  letterSpacing: number
}

/** 形状图层。 */
export interface CanvasShapeLayer extends CanvasBaseLayer {
  type: 'shape'
  shape: 'rect' | 'ellipse' | 'line'
  fill: string
  stroke: string
  strokeWidth: number
  /** 圆角半径（仅 rect）。 */
  radius: number
}

/** 分组图层。 */
export interface CanvasGroupLayer extends CanvasBaseLayer {
  type: 'group'
}

/** 任意图层。 */
export type CanvasLayer =
  | CanvasImageLayer
  | CanvasTextLayer
  | CanvasShapeLayer
  | CanvasGroupLayer

/** 画布资产（图片或位图蒙版）。 */
export interface CanvasAsset {
  id: string
  /** 原始文件名（可选，旧文档没有该字段）。 */
  name?: string
  kind: 'image' | 'mask'
  /** 可直接用于 `<img src>` 的地址。 */
  uri: string
  width: number
  height: number
  mime: string
  createdAt: string
}

/** 完整画布文档。 */
export interface CanvasDocument {
  version: 1
  meta: CanvasMeta
  selection: CanvasSelection
  assets: Record<string, CanvasAsset>
  /** 根层级绘制顺序：底 → 顶。 */
  rootOrder: string[]
  /** groupId → 子层绘制顺序。 */
  children: Record<string, string[]>
  layers: Record<string, CanvasLayer>
}

// ------------------------------------------------------------------ 默认值

/** 默认调色参数（全部为中性）。 */
export const NEUTRAL_ADJUSTMENTS: CanvasAdjustments = {
  brightness: 0,
  contrast: 0,
  saturation: 0,
  hue: 0,
  temperature: 0,
  exposure: 0,
  blur: 0
}

/** 默认蒙版。 */
export const DEFAULT_MASK: CanvasMask = {
  kind: 'linear',
  angle: 180,
  start: 0,
  end: 1,
  invert: false,
  feather: 0,
  enabled: true
}

/** 默认变换。 */
export function defaultTransform(width = 320, height = 180): CanvasTransform {
  return { x: 0, y: 0, width, height, rotation: 0, scaleX: 1, scaleY: 1 }
}

/** 创建空白画布。 */
export function createCanvasDocument(
  width = 1280,
  height = 800,
  background = '#ffffff'
): CanvasDocument {
  return {
    version: 1,
    meta: { width, height, dpi: 72, colorSpace: 'srgb', background },
    selection: { layerId: null, feather: 0 },
    assets: {},
    rootOrder: [],
    children: {},
    layers: {}
  }
}

// ------------------------------------------------------------------ 校验

const rectSchema = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
  width: z.number().finite().nonnegative(),
  height: z.number().finite().nonnegative()
})

const pointSchema = z.object({ x: z.number().finite(), y: z.number().finite() })

const adjustmentsSchema = z.object({
  brightness: z.number().min(-100).max(100),
  contrast: z.number().min(-100).max(100),
  saturation: z.number().min(-100).max(100),
  hue: z.number().min(-180).max(180),
  temperature: z.number().min(-100).max(100),
  exposure: z.number().min(-100).max(100),
  blur: z.number().min(0).max(50)
})

const maskSchema = z.object({
  kind: z.enum(['linear', 'radial', 'polygon', 'asset']),
  angle: z.number().min(-360).max(360),
  start: z.number().min(0).max(1),
  end: z.number().min(0).max(1),
  points: z.array(pointSchema).max(512).optional(),
  assetId: z.string().max(64).optional(),
  invert: z.boolean(),
  feather: z.number().min(0).max(200),
  enabled: z.boolean()
})

const transformSchema = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
  width: z.number().finite().nonnegative(),
  height: z.number().finite().nonnegative(),
  rotation: z.number().min(-3600).max(3600),
  scaleX: z.number().min(-100).max(100),
  scaleY: z.number().min(-100).max(100)
})

const shadowSchema = z.object({
  x: z.number().finite().min(-10000).max(10000),
  y: z.number().finite().min(-10000).max(10000),
  blur: z.number().min(0).max(500),
  spread: z.number().min(-500).max(500),
  color: z.string().max(256)
})

const baseLayerShape = {
  id: z.string().min(1).max(64),
  name: z.string().min(1).max(200),
  parentId: z.string().max(64).nullable(),
  visible: z.boolean(),
  locked: z.boolean(),
  opacity: z.number().min(0).max(1),
  blendMode: z.enum(BLEND_MODES),
  transform: transformSchema,
  clippingMask: z.boolean(),
  mask: maskSchema.optional(),
  shadow: shadowSchema.optional(),
  adjustments: adjustmentsSchema
}

const imageLayerSchema = z.object({
  ...baseLayerShape,
  type: z.literal('image'),
  assetId: z.string().min(1).max(64)
})

const textLayerSchema = z.object({
  ...baseLayerShape,
  type: z.literal('text'),
  text: z.string().max(5000),
  fontFamily: z.string().max(200),
  fontSize: z.number().min(1).max(1000),
  fontWeight: z.number().int().min(100).max(900),
  color: z.string().max(256),
  align: z.enum(['left', 'center', 'right']),
  lineHeight: z.number().min(0.5).max(4),
  letterSpacing: z.number().min(-20).max(100)
})

const shapeLayerSchema = z.object({
  ...baseLayerShape,
  type: z.literal('shape'),
  shape: z.enum(['rect', 'ellipse', 'line']),
  fill: z.string().max(1024),
  stroke: z.string().max(1024),
  strokeWidth: z.number().min(0).max(200),
  radius: z.number().min(0).max(2000)
})

const groupLayerSchema = z.object({
  ...baseLayerShape,
  type: z.literal('group')
})

const layerSchema = z.discriminatedUnion('type', [
  imageLayerSchema,
  textLayerSchema,
  shapeLayerSchema,
  groupLayerSchema
])

const assetSchema = z.object({
  id: z.string().min(1).max(64),
  name: z.string().max(200).optional(),
  kind: z.enum(['image', 'mask']),
  uri: z.string().min(1).max(500),
  width: z.number().finite().nonnegative(),
  height: z.number().finite().nonnegative(),
  mime: z.string().max(100),
  createdAt: z.string().max(40)
})

/** 画布文档校验 schema；IPC 与数据库读取入口都经过它。 */
export const canvasDocumentSchema = z.object({
  version: z.literal(1),
  meta: z.object({
    width: z.number().int().min(64).max(16384),
    height: z.number().int().min(64).max(16384),
    dpi: z.number().min(36).max(600),
    colorSpace: z.enum(['srgb', 'display-p3']),
    background: z.string().max(1024)
  }),
  selection: z.object({
    layerId: z.string().max(64).nullable(),
    layerIds: z.array(z.string().max(64)).max(5000).optional(),
    rect: rectSchema.optional(),
    polygon: z.array(pointSchema).max(1024).optional(),
    feather: z.number().min(0).max(200)
  }),
  assets: z.record(z.string(), assetSchema),
  rootOrder: z.array(z.string()).max(5000),
  children: z.record(z.string(), z.array(z.string()).max(5000)),
  layers: z.record(z.string(), layerSchema)
})

/** 校验并返回画布文档；非法时抛出 `ZodError`。 */
export function parseCanvasDocument(value: unknown): CanvasDocument {
  return canvasDocumentSchema.parse(value) as CanvasDocument
}

/** 宽松校验：失败时返回 null，供持久化读取降级使用。 */
export function tryParseCanvasDocument(value: unknown): CanvasDocument | null {
  const result = canvasDocumentSchema.safeParse(value)
  return result.success ? (result.data as CanvasDocument) : null
}
