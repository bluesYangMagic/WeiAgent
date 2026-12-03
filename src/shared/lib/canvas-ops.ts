/**
 * 画布文档的纯函数算子。
 *
 * 渲染层的手动操作与主进程的 AI 工具共用这一套实现，保证两边语义一致。
 * 所有函数都不修改入参，返回新的文档对象。
 */
import type {
  BlendMode,
  CanvasAdjustments,
  CanvasAsset,
  CanvasDocument,
  CanvasGroupLayer,
  CanvasImageLayer,
  CanvasLayer,
  CanvasMask,
  CanvasPoint,
  CanvasRect,
  CanvasSelection,
  CanvasShadow,
  CanvasShapeLayer,
  CanvasTextLayer,
  CanvasTransform
} from '../domain/canvas'
import { DEFAULT_MASK, NEUTRAL_ADJUSTMENTS, defaultTransform } from '../domain/canvas'

/** 生成一个短 ID；主进程与渲染层都有 `crypto.randomUUID`。 */
export function newId(prefix = 'l'): string {
  return `${prefix}_${globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`
}

/** 把数值夹在区间内。 */
export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

/** 解析 `#rgb` / `#rrggbb`；其它格式（渐变等）返回 null。 */
function parseHexColor(
  color: string
): { r: number; g: number; b: number } | null {
  const match = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color.trim())
  const hex = match?.[1]
  if (!hex) return null
  const full =
    hex.length === 3
      ? hex
          .split('')
          .map((char) => char + char)
          .join('')
      : hex
  return {
    r: parseInt(full.slice(0, 2), 16),
    g: parseInt(full.slice(2, 4), 16),
    b: parseInt(full.slice(4, 6), 16)
  }
}

/**
 * 按背景色选择可读的文字色。
 *
 * 浅色背景返回深色墨色；深色背景或无法解析的背景（渐变等）沿用旧的浅色，
 * 避免改变既有深色设计的表现。
 */
export function readableTextColor(background: string | undefined): string {
  const rgb = background ? parseHexColor(background) : null
  if (!rgb) return '#f8fafc'
  const luminance = (0.299 * rgb.r + 0.587 * rgb.g + 0.114 * rgb.b) / 255
  return luminance > 0.6 ? '#0f172a' : '#f8fafc'
}

/** 与 `readableTextColor` 配套的次级文字色。 */
export function mutedTextColor(background: string | undefined): string {
  return readableTextColor(background) === '#0f172a' ? '#475569' : '#cbd5e1'
}

/** 深拷贝文档；画布文档体积很小，直接结构化克隆最省心。 */
function copy(doc: CanvasDocument): CanvasDocument {
  return structuredClone(doc)
}

/** 取某个父级下的有序 ID 列表。 */
export function orderOf(doc: CanvasDocument, parentId: string | null): string[] {
  return parentId === null ? doc.rootOrder : (doc.children[parentId] ?? [])
}

/** 写入某个父级下的有序 ID 列表。 */
function setOrder(
  doc: CanvasDocument,
  parentId: string | null,
  order: string[]
): void {
  if (parentId === null) {
    doc.rootOrder = order
  } else {
    doc.children[parentId] = order
  }
}

/** 图层是否存在于文档中。 */
export function hasLayer(doc: CanvasDocument, id: string): boolean {
  return Object.prototype.hasOwnProperty.call(doc.layers, id)
}

/** 清理不存在/重复的选择 ID，并同步活动图层。 */
export function normalizeSelection(
  doc: CanvasDocument,
  selection: CanvasSelection
): CanvasSelection {
  const result: CanvasSelection = { ...selection }
  if (result.layerIds !== undefined) {
    const ids: string[] = []
    for (const id of result.layerIds) {
      if (!doc.layers[id] || ids.includes(id)) continue
      ids.push(id)
      if (ids.length >= 5000) break
    }
    if (ids.length === 0) {
      delete result.layerIds
      result.layerId = null
    } else {
      result.layerIds = ids
      result.layerId = ids[ids.length - 1] ?? null
    }
  } else if (result.layerId && !doc.layers[result.layerId]) {
    result.layerId = null
  }
  return result
}

/** 当前选中的图层 ID（多选优先，过滤不存在的图层）。 */
export function selectedLayerIds(doc: CanvasDocument): string[] {
  const raw =
    doc.selection.layerIds && doc.selection.layerIds.length > 0
      ? doc.selection.layerIds
      : doc.selection.layerId
        ? [doc.selection.layerId]
        : []
  return raw.filter((id) => Boolean(doc.layers[id]))
}

/** 展开某图层及其所有后代 ID（用于删除）。 */
export function descendantIds(doc: CanvasDocument, id: string): string[] {
  const result: string[] = []
  const walk = (current: string): void => {
    result.push(current)
    for (const child of doc.children[current] ?? []) walk(child)
  }
  walk(id)
  return result
}

// ------------------------------------------------------------------ 构造

/** 图层通用初始参数。 */
export interface LayerInit {
  name?: string
  parentId?: string | null
  transform?: Partial<CanvasTransform>
  visible?: boolean
  locked?: boolean
  opacity?: number
  blendMode?: BlendMode
  clippingMask?: boolean
  mask?: CanvasMask
  shadow?: CanvasShadow
  adjustments?: Partial<CanvasAdjustments>
}

/** 去掉值为 undefined 的键，避免覆盖默认值。 */
function defined<T extends object>(value: T | undefined): Partial<T> {
  if (!value) return {}
  return Object.fromEntries(
    Object.entries(value).filter(([, item]) => item !== undefined)
  ) as Partial<T>
}

function base(type: CanvasLayer['type'], id: string, init: LayerInit) {
  return {
    id,
    name: init.name ?? type,
    type,
    parentId: init.parentId ?? null,
    visible: init.visible ?? true,
    locked: init.locked ?? false,
    opacity: clamp(init.opacity ?? 1, 0, 1),
    blendMode: init.blendMode ?? 'normal',
    transform: { ...defaultTransform(), ...defined(init.transform) },
    clippingMask: init.clippingMask ?? false,
    ...(init.mask ? { mask: { ...init.mask } } : {}),
    ...(init.shadow ? { shadow: { ...init.shadow } } : {}),
    adjustments: { ...NEUTRAL_ADJUSTMENTS, ...defined(init.adjustments) }
  }
}

/** 创建图片图层。 */
export function createImageLayer(
  id: string,
  assetId: string,
  init: LayerInit = {}
): CanvasImageLayer {
  return { ...base('image', id, init), type: 'image', assetId }
}

/** 创建文本图层。 */
export function createTextLayer(
  id: string,
  text: string,
  init: LayerInit & {
    fontFamily?: string
    fontSize?: number
    fontWeight?: number
    color?: string
    align?: 'left' | 'center' | 'right'
    lineHeight?: number
    letterSpacing?: number
  } = {}
): CanvasTextLayer {
  return {
    ...base('text', id, init),
    type: 'text',
    text,
    fontFamily: init.fontFamily ?? 'Inter, sans-serif',
    fontSize: init.fontSize ?? 48,
    fontWeight: init.fontWeight ?? 600,
    color: init.color ?? '#1f2937',
    align: init.align ?? 'left',
    lineHeight: init.lineHeight ?? 1.2,
    letterSpacing: init.letterSpacing ?? 0
  }
}

/** 创建形状图层。 */
export function createShapeLayer(
  id: string,
  shape: CanvasShapeLayer['shape'],
  init: LayerInit & {
    fill?: string
    stroke?: string
    strokeWidth?: number
    radius?: number
  } = {}
): CanvasShapeLayer {
  return {
    ...base('shape', id, init),
    type: 'shape',
    shape,
    fill: init.fill ?? '#3b82f6',
    stroke: init.stroke ?? 'transparent',
    strokeWidth: init.strokeWidth ?? 0,
    radius: init.radius ?? 0
  }
}

/** 创建分组图层。 */
export function createGroupLayer(id: string, init: LayerInit = {}): CanvasGroupLayer {
  return { ...base('group', id, init), type: 'group' }
}

// ------------------------------------------------------------------ 结构操作

/** 在指定父级与位置插入图层；父级必须是 group 或 null。 */
export function addLayer(
  doc: CanvasDocument,
  layer: CanvasLayer,
  options: { parentId?: string | null; index?: number } = {}
): CanvasDocument {
  const next = copy(doc)
  const parentId = options.parentId ?? layer.parentId ?? null
  if (parentId !== null) {
    const parent = next.layers[parentId]
    if (!parent || parent.type !== 'group') {
      throw new Error(`父级不是分组：${parentId}`)
    }
  }
  const inserted: CanvasLayer = { ...layer, parentId }
  next.layers[inserted.id] = inserted
  if (inserted.type === 'group') next.children[inserted.id] = []

  const order = [...orderOf(next, parentId)]
  const index = options.index ?? order.length
  order.splice(clamp(index, 0, order.length), 0, inserted.id)
  setOrder(next, parentId, order)
  return next
}

/** 删除图层及其后代。 */
export function removeLayer(doc: CanvasDocument, id: string): CanvasDocument {
  if (!hasLayer(doc, id)) return doc
  const next = copy(doc)
  const layer = next.layers[id]
  if (!layer) return doc

  const parentId = layer.parentId
  setOrder(
    next,
    parentId,
    orderOf(next, parentId).filter((item) => item !== id)
  )
  const removed = descendantIds(next, id)
  for (const descendant of removed) {
    delete next.layers[descendant]
    delete next.children[descendant]
  }
  // 选中的可能是被删除图层的后代，也要一并清空。
  next.selection = normalizeSelection(next, next.selection)
  return next
}

/** 把图层移动到新的父级/位置。 */
export function moveLayer(
  doc: CanvasDocument,
  id: string,
  target: { parentId?: string | null; index?: number }
): CanvasDocument {
  const layer = doc.layers[id]
  if (!layer) return doc
  // `undefined` = 保持原父级；`null` = 移到根层级，两者必须区分。
  const parentId = target.parentId !== undefined ? target.parentId : (layer.parentId ?? null)
  if (parentId !== null) {
    const parent = doc.layers[parentId]
    if (!parent || parent.type !== 'group') {
      throw new Error(`父级不是分组：${parentId}`)
    }
    // 不允许把分组移动到自己的后代里（会形成环）。
    if (descendantIds(doc, id).includes(parentId)) {
      throw new Error('不能把分组移动到自身内部')
    }
  }

  const next = copy(doc)
  const moved = next.layers[id]
  if (!moved) return doc
  setOrder(
    next,
    moved.parentId,
    orderOf(next, moved.parentId).filter((item) => item !== id)
  )
  moved.parentId = parentId
  const order = [...orderOf(next, parentId)]
  order.splice(clamp(target.index ?? order.length, 0, order.length), 0, id)
  setOrder(next, parentId, order)
  return next
}

/** 可被 `updateLayer` 修改的字段。 */
export type LayerPatch = {
  name?: string
  visible?: boolean
  locked?: boolean
  opacity?: number
  blendMode?: BlendMode
  clippingMask?: boolean
  transform?: Partial<CanvasTransform>
  parentId?: string | null
  /** 传 null 删除投影。 */
  shadow?: CanvasShadow | null
}

/** 更新图层的通用字段；`parentId` 变更请优先用 `moveLayer`。 */
export function updateLayer(
  doc: CanvasDocument,
  id: string,
  patch: LayerPatch
): CanvasDocument {
  const layer = doc.layers[id]
  if (!layer) throw new Error(`图层不存在：${id}`)
  const next = copy(doc)
  const target = next.layers[id]
  if (!target) return doc

  if (patch.name !== undefined) target.name = patch.name.slice(0, 200) || target.name
  if (patch.visible !== undefined) target.visible = patch.visible
  if (patch.locked !== undefined) target.locked = patch.locked
  if (patch.opacity !== undefined) target.opacity = clamp(patch.opacity, 0, 1)
  if (patch.blendMode !== undefined) target.blendMode = patch.blendMode
  if (patch.clippingMask !== undefined) target.clippingMask = patch.clippingMask
  if (patch.transform) {
    const t = patch.transform
    target.transform = {
      x: t.x ?? target.transform.x,
      y: t.y ?? target.transform.y,
      width: Math.max(0, t.width ?? target.transform.width),
      height: Math.max(0, t.height ?? target.transform.height),
      rotation: clamp(t.rotation ?? target.transform.rotation, -3600, 3600),
      scaleX: clamp(t.scaleX ?? target.transform.scaleX, -100, 100),
      scaleY: clamp(t.scaleY ?? target.transform.scaleY, -100, 100)
    }
  }
  if (patch.shadow !== undefined) {
    if (patch.shadow === null) {
      delete target.shadow
    } else {
      target.shadow = {
        x: clamp(patch.shadow.x, -10000, 10000),
        y: clamp(patch.shadow.y, -10000, 10000),
        blur: clamp(patch.shadow.blur, 0, 500),
        spread: clamp(patch.shadow.spread, -500, 500),
        color: patch.shadow.color.slice(0, 256)
      }
    }
  }
  if (patch.parentId !== undefined && patch.parentId !== target.parentId) {
    // 先移动，再把同一 patch 的其余字段应用到移动后的文档，避免 transform 被丢弃。
    const moved = moveLayer(doc, id, { parentId: patch.parentId })
    const rest: LayerPatch = { ...patch }
    delete rest.parentId
    return Object.keys(rest).length > 0 ? updateLayer(moved, id, rest) : moved
  }
  return next
}

/** 更新图层类型特有的属性（文本/形状/图片）。 */
export function updateLayerProps(
  doc: CanvasDocument,
  id: string,
  props: Partial<CanvasTextLayer> | Partial<CanvasShapeLayer> | Partial<CanvasImageLayer>
): CanvasDocument {
  const layer = doc.layers[id]
  if (!layer) throw new Error(`图层不存在：${id}`)
  const next = copy(doc)
  const target = next.layers[id]
  if (!target) return doc
  // 只允许覆盖同类型的专属字段，避免把 text 字段写进 shape。
  const allowed = new Set<string>([
    'text',
    'fontFamily',
    'fontSize',
    'fontWeight',
    'color',
    'align',
    'lineHeight',
    'letterSpacing',
    'shape',
    'fill',
    'stroke',
    'strokeWidth',
    'radius',
    'assetId'
  ])
  for (const [key, value] of Object.entries(props)) {
    if (allowed.has(key) && value !== undefined) {
      ;(target as unknown as Record<string, unknown>)[key] = value
    }
  }
  return next
}

// ------------------------------------------------------------------ 调色 / 蒙版

/** 增量更新调色参数；`reset` 时恢复中性。 */
export function adjustLayer(
  doc: CanvasDocument,
  id: string,
  patch: Partial<CanvasAdjustments>,
  reset = false
): CanvasDocument {
  const layer = doc.layers[id]
  if (!layer) throw new Error(`图层不存在：${id}`)
  const next = copy(doc)
  const target = next.layers[id]
  if (!target) return doc
  if (reset) {
    target.adjustments = { ...NEUTRAL_ADJUSTMENTS }
    return next
  }
  const current = target.adjustments
  target.adjustments = {
    brightness: clamp(patch.brightness ?? current.brightness, -100, 100),
    contrast: clamp(patch.contrast ?? current.contrast, -100, 100),
    saturation: clamp(patch.saturation ?? current.saturation, -100, 100),
    hue: clamp(patch.hue ?? current.hue, -180, 180),
    temperature: clamp(patch.temperature ?? current.temperature, -100, 100),
    exposure: clamp(patch.exposure ?? current.exposure, -100, 100),
    blur: clamp(patch.blur ?? current.blur, 0, 50)
  }
  return next
}

/** 应用/替换蒙版；传 null 表示移除。 */
export function applyMask(
  doc: CanvasDocument,
  id: string,
  mask: Partial<CanvasMask> | null
): CanvasDocument {
  const layer = doc.layers[id]
  if (!layer) throw new Error(`图层不存在：${id}`)
  const next = copy(doc)
  const target = next.layers[id]
  if (!target) return doc
  if (mask === null) {
    delete target.mask
    return next
  }
  target.mask = {
    ...DEFAULT_MASK,
    ...(target.mask ?? {}),
    ...mask,
    start: clamp(mask.start ?? target.mask?.start ?? DEFAULT_MASK.start, 0, 1),
    end: clamp(mask.end ?? target.mask?.end ?? DEFAULT_MASK.end, 0, 1),
    feather: clamp(mask.feather ?? target.mask?.feather ?? 0, 0, 200)
  }
  return next
}

/** 反转图层蒙版。 */
export function invertMask(doc: CanvasDocument, id: string): CanvasDocument {
  return applyMask(doc, id, { invert: !(doc.layers[id]?.mask?.invert ?? false) })
}

// ------------------------------------------------------------------ 选区 / 资产

/** 更新选区；传 `layerId: null` 清空图层选择。 */
export function setSelection(
  doc: CanvasDocument,
  selection: Partial<CanvasSelection>
): CanvasDocument {
  const next = copy(doc)
  const merged: CanvasSelection = {
    ...next.selection,
    ...selection,
    feather: clamp(selection.feather ?? next.selection.feather, 0, 200)
  }
  // 只给活动图层时视为单选，清掉旧的多选集合；区域选区与图层选择可以共存。
  if (selection.layerIds === undefined && selection.layerId !== undefined) {
    delete merged.layerIds
  }
  next.selection = normalizeSelection(next, merged)
  return next
}

/** 清空选区（保留羽化设置）。 */
export function clearSelection(doc: CanvasDocument): CanvasDocument {
  const next = copy(doc)
  next.selection = { layerId: null, feather: next.selection.feather }
  return next
}

// ------------------------------------------------------------------ 世界坐标 / 布局 / 分组

/** 祖先组是否带旋转或缩放；这类组合不参与精确对齐与导出。 */
export function hasUnsupportedAncestorTransform(
  doc: CanvasDocument,
  id: string
): boolean {
  let current = doc.layers[id]
  while (current?.parentId) {
    const parent = doc.layers[current.parentId]
    if (!parent) break
    if (
      Math.abs(parent.transform.rotation) > 0.01 ||
      Math.abs(parent.transform.scaleX - 1) > 0.001 ||
      Math.abs(parent.transform.scaleY - 1) > 0.001
    ) {
      return true
    }
    current = parent
  }
  return false
}

/** 断言所有图层都能用平移换算世界坐标。 */
export function assertWorldCoords(doc: CanvasDocument, ids: string[]): void {
  if (ids.some((id) => hasUnsupportedAncestorTransform(doc, id))) {
    throw new Error('图层位于旋转或缩放过的分组内，暂不支持精确对齐、分组或导出')
  }
}

/** 图层在世界坐标中的原点（累加祖先组的 x/y）。 */
export function worldOrigin(doc: CanvasDocument, id: string): CanvasPoint {
  let x = 0
  let y = 0
  let current = doc.layers[id]
  while (current?.parentId) {
    const parent = doc.layers[current.parentId]
    if (!parent) break
    x += parent.transform.x
    y += parent.transform.y
    current = parent
  }
  return { x, y }
}

/** 图层在世界坐标中的包围盒。 */
export function worldRect(doc: CanvasDocument, layer: CanvasLayer): CanvasRect {
  const origin = worldOrigin(doc, layer.id)
  return {
    x: origin.x + layer.transform.x,
    y: origin.y + layer.transform.y,
    width: layer.transform.width,
    height: layer.transform.height
  }
}

/** 去掉祖先也被选中的后代，避免一次操作移动两次。 */
export function rootSelectedIds(doc: CanvasDocument, ids: string[]): string[] {
  const set = new Set(ids.filter((id) => Boolean(doc.layers[id])))
  return [...set].filter((id) => {
    let parent = doc.layers[id]?.parentId ?? null
    while (parent) {
      if (set.has(parent)) return false
      parent = doc.layers[parent]?.parentId ?? null
    }
    return true
  })
}

/** 自身或任一祖先是否锁定。 */
export function isEffectivelyLocked(doc: CanvasDocument, id: string): boolean {
  let current: string | null = id
  while (current) {
    const layer: CanvasLayer | undefined = doc.layers[current]
    if (!layer) return false
    if (layer.locked) return true
    current = layer.parentId
  }
  return false
}

/** 自身或任一祖先是否可见。 */
export function isEffectivelyVisible(doc: CanvasDocument, id: string): boolean {
  let current: string | null = id
  while (current) {
    const layer: CanvasLayer | undefined = doc.layers[current]
    if (!layer) return false
    if (!layer.visible) return false
    current = layer.parentId
  }
  return true
}

/** 可整体选择的顶层图层：有效可见且未锁定。 */
export function selectableRootIds(doc: CanvasDocument): string[] {
  return doc.rootOrder.filter(
    (id) =>
      Boolean(doc.layers[id]) &&
      isEffectivelyVisible(doc, id) &&
      !isEffectivelyLocked(doc, id)
  )
}

/** 点是否落在矩形内（含边界）。 */
export function rectContainsPoint(rect: CanvasRect, point: CanvasPoint): boolean {
  return (
    point.x >= rect.x &&
    point.x <= rect.x + rect.width &&
    point.y >= rect.y &&
    point.y <= rect.y + rect.height
  )
}

/** 多个图层的世界包围盒；没有有效图层时返回 null。 */
export function boundsOfLayers(
  doc: CanvasDocument,
  ids: string[]
): CanvasRect | null {
  const roots = rootSelectedIds(doc, ids)
  if (roots.length === 0) return null
  let minX = Number.POSITIVE_INFINITY
  let minY = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY
  for (const id of roots) {
    const layer = doc.layers[id]
    if (!layer) continue
    const rect = worldRect(doc, layer)
    minX = Math.min(minX, rect.x)
    minY = Math.min(minY, rect.y)
    maxX = Math.max(maxX, rect.x + rect.width)
    maxY = Math.max(maxY, rect.y + rect.height)
  }
  if (!Number.isFinite(minX)) return null
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY }
}

/** 对齐模式。 */
export type AlignMode =
  | 'left'
  | 'hcenter'
  | 'right'
  | 'top'
  | 'vcenter'
  | 'bottom'

/** 世界坐标对齐；`anchor=canvas` 时对齐画布，否则对齐选区包围盒。 */
export function alignLayers(
  doc: CanvasDocument,
  ids: string[],
  mode: AlignMode,
  anchor: 'canvas' | 'selection' = 'selection'
): CanvasDocument {
  assertWorldCoords(doc, ids)
  const roots = rootSelectedIds(doc, ids)
  if (roots.length === 0) return doc
  const anchorRect =
    anchor === 'canvas'
      ? { x: 0, y: 0, width: doc.meta.width, height: doc.meta.height }
      : boundsOfLayers(doc, roots)
  if (!anchorRect) return doc

  const next = copy(doc)
  for (const id of roots) {
    const layer = next.layers[id]
    if (!layer) continue
    const rect = worldRect(next, layer)
    let dx = 0
    let dy = 0
    switch (mode) {
      case 'left':
        dx = anchorRect.x - rect.x
        break
      case 'hcenter':
        dx = anchorRect.x + anchorRect.width / 2 - (rect.x + rect.width / 2)
        break
      case 'right':
        dx = anchorRect.x + anchorRect.width - (rect.x + rect.width)
        break
      case 'top':
        dy = anchorRect.y - rect.y
        break
      case 'vcenter':
        dy = anchorRect.y + anchorRect.height / 2 - (rect.y + rect.height / 2)
        break
      case 'bottom':
        dy = anchorRect.y + anchorRect.height - (rect.y + rect.height)
        break
    }
    // 对齐到整像素；半像素会让文字发虚。
    layer.transform = {
      ...layer.transform,
      x: layer.transform.x + Math.round(dx),
      y: layer.transform.y + Math.round(dy)
    }
  }
  return next
}

/** 等距分布（保持首尾不动）。 */
export function distributeLayers(
  doc: CanvasDocument,
  ids: string[],
  axis: 'horizontal' | 'vertical'
): CanvasDocument {
  assertWorldCoords(doc, ids)
  const roots = rootSelectedIds(doc, ids)
  if (roots.length < 3) return doc
  const entries = roots
    .map((id) => {
      const layer = doc.layers[id]
      return layer ? { id, rect: worldRect(doc, layer) } : null
    })
    .filter((entry): entry is { id: string; rect: CanvasRect } => entry !== null)
    .sort((a, b) => (axis === 'horizontal' ? a.rect.x - b.rect.x : a.rect.y - b.rect.y))
  if (entries.length < 3) return doc

  const first = entries[0]!
  const last = entries[entries.length - 1]!
  const size = (rect: CanvasRect): number =>
    axis === 'horizontal' ? rect.width : rect.height
  const start = (rect: CanvasRect): number =>
    axis === 'horizontal' ? rect.x : rect.y
  const totalSize = entries.reduce((sum, entry) => sum + size(entry.rect), 0)
  const span = start(last.rect) + size(last.rect) - start(first.rect)
  const gap = (span - totalSize) / (entries.length - 1)

  const next = copy(doc)
  let cursor = start(first.rect)
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!
    const layer = next.layers[entry.id]
    if (!layer) continue
    if (index > 0 && index < entries.length - 1) {
      const delta = cursor - start(entry.rect)
      layer.transform = {
        ...layer.transform,
        ...(axis === 'horizontal'
          ? { x: layer.transform.x + Math.round(delta) }
          : { y: layer.transform.y + Math.round(delta) })
      }
    }
    cursor += size(entry.rect) + gap
  }
  return next
}

/** 组合图层；只接受同一父级的根选中层。 */
export function groupLayers(
  doc: CanvasDocument,
  ids: string[],
  options: { idFactory: (prefix?: string) => string; name?: string }
): { doc: CanvasDocument; groupId: string } {
  const roots = rootSelectedIds(doc, ids)
  if (roots.length < 2) throw new Error('至少选择两个图层才能组合')
  assertWorldCoords(doc, roots)
  const parents = new Set(roots.map((id) => doc.layers[id]?.parentId ?? null))
  if (parents.size > 1) throw new Error('只能组合同一层级的图层')
  const parentId = [...parents][0] ?? null
  const bounds = boundsOfLayers(doc, roots)
  if (!bounds) throw new Error('没有可组合的图层')

  const parentOrigin = parentId ? worldOrigin(doc, parentId) : { x: 0, y: 0 }
  const groupId = options.idFactory('group')
  const group = createGroupLayer(groupId, {
    name: options.name ?? '分组',
    transform: {
      x: bounds.x - parentOrigin.x,
      y: bounds.y - parentOrigin.y,
      width: bounds.width,
      height: bounds.height
    }
  })

  const order = parentId === null ? doc.rootOrder : (doc.children[parentId] ?? [])
  const sorted = [...roots].sort((a, b) => order.indexOf(a) - order.indexOf(b))
  const topIndex = Math.max(...sorted.map((id) => order.indexOf(id)))
  let next = addLayer(doc, group, { parentId, index: topIndex + 1 })

  for (const id of sorted) {
    const layer = next.layers[id]
    if (!layer) continue
    // 移动前先记录世界位置；移动后再换算成组内局部坐标。
    const rect = worldRect(next, layer)
    next = moveLayer(next, id, { parentId: groupId })
    const moved = next.layers[id]
    if (!moved) continue
    moved.transform = {
      ...moved.transform,
      x: rect.x - bounds.x,
      y: rect.y - bounds.y
    }
  }
  return { doc: next, groupId }
}

/** 取消组合：子层上移到组的父级并保持世界位置。 */
export function ungroupLayer(
  doc: CanvasDocument,
  groupId: string
): { doc: CanvasDocument; affected: string[] } {
  const group = doc.layers[groupId]
  if (!group) throw new Error(`图层不存在：${groupId}`)
  if (group.type !== 'group') throw new Error('只有分组可以取消组合')
  assertWorldCoords(doc, [groupId])

  const parentId = group.parentId
  // 组的「世界原点」包含组自身的 x/y；worldOrigin 只累加祖先。
  const ancestorOrigin = worldOrigin(doc, groupId)
  const groupOrigin = {
    x: ancestorOrigin.x + group.transform.x,
    y: ancestorOrigin.y + group.transform.y
  }
  const parentOrigin = parentId ? worldOrigin(doc, parentId) : { x: 0, y: 0 }
  const order = parentId === null ? [...doc.rootOrder] : [...(doc.children[parentId] ?? [])]
  const groupIndex = order.indexOf(groupId)
  const children = [...(doc.children[groupId] ?? [])]

  let next = copy(doc)
  const affected: string[] = []
  for (let index = 0; index < children.length; index += 1) {
    const childId = children[index]
    if (!childId) continue
    const child = next.layers[childId]
    if (!child) continue
    next = moveLayer(next, childId, { parentId, index: groupIndex + index })
    const moved = next.layers[childId]
    if (!moved) continue
    moved.transform = {
      ...moved.transform,
      x: moved.transform.x + groupOrigin.x - parentOrigin.x,
      y: moved.transform.y + groupOrigin.y - parentOrigin.y
    }
    affected.push(childId)
  }
  next = removeLayer(next, groupId)
  return { doc: next, affected: affected.filter((id) => Boolean(next.layers[id])) }
}

/** 应用内剪贴板：保存图层子树而不是 ID，源被删除后仍可粘贴。 */
export interface LayerClipboard {
  layers: Record<string, CanvasLayer>
  children: Record<string, string[]>
  roots: string[]
  /** 根图层复制时的世界原点，粘贴回根层时需要它来保持位置。 */
  worldOrigins: Record<string, CanvasPoint>
}

/** 复制选中图层的子树快照。 */
export function copyLayers(doc: CanvasDocument, ids: string[]): LayerClipboard | null {
  const roots = rootSelectedIds(doc, ids)
  if (roots.length === 0) return null
  const layers: Record<string, CanvasLayer> = {}
  const children: Record<string, string[]> = {}
  const worldOrigins: Record<string, CanvasPoint> = {}
  const visit = (id: string): void => {
    const layer = doc.layers[id]
    if (!layer) return
    layers[id] = structuredClone(layer)
    if (layer.type === 'group') {
      const kids = doc.children[id] ?? []
      children[id] = [...kids]
      kids.forEach(visit)
    }
  }
  roots.forEach(visit)
  for (const id of roots) {
    worldOrigins[id] = worldOrigin(doc, id)
  }
  return { layers, children, roots, worldOrigins }
}

/** 把剪贴板内容粘贴到根层级并偏移；返回新 ID。 */
export function pasteLayers(
  doc: CanvasDocument,
  clipboard: LayerClipboard,
  options: { idFactory: (prefix?: string) => string; offsetX?: number; offsetY?: number }
): { doc: CanvasDocument; affected: string[] } {
  const next = copy(doc)
  const affected: string[] = []
  const offsetX = options.offsetX ?? 16
  const offsetY = options.offsetY ?? 16

  const clone = (id: string, parentId: string | null, isRoot: boolean): string | null => {
    const source = clipboard.layers[id]
    if (!source) return null
    const prefix =
      source.type === 'shape' ? 'shape' : source.type === 'text' ? 'text' : 'layer'
    const newId = options.idFactory(prefix)
    const layer = structuredClone(source)
    layer.id = newId
    layer.parentId = parentId
    layer.name = `${layer.name.replace(/ 副本$/, '')} 副本`
    if (isRoot) {
      // 粘贴到根层：把原来的组内局部坐标换算成世界坐标，再偏移。
      const origin = clipboard.worldOrigins[id] ?? { x: 0, y: 0 }
      layer.transform = {
        ...layer.transform,
        x: origin.x + layer.transform.x + offsetX,
        y: origin.y + layer.transform.y + offsetY
      }
    }
    next.layers[newId] = layer
    if (source.type === 'group') {
      next.children[newId] = []
      const bucket = next.children[newId]
      for (const childId of clipboard.children[id] ?? []) {
        const clonedChild = clone(childId, newId, false)
        if (clonedChild && bucket) bucket.push(clonedChild)
      }
    }
    return newId
  }

  for (const rootId of clipboard.roots) {
    const newId = clone(rootId, null, true)
    if (newId) {
      next.rootOrder.push(newId)
      affected.push(newId)
    }
  }
  return { doc: next, affected }
}

/** 复制图层的可选项。 */
export interface DuplicateOptions {
  idFactory: (prefix?: string) => string
  offsetX?: number
  offsetY?: number
  /** 每层复制份数，1..20。 */
  count?: number
}

/** 深拷贝图层子树并按数量插入到原图层上方。 */
export function duplicateLayers(
  doc: CanvasDocument,
  ids: string[],
  options: DuplicateOptions
): { doc: CanvasDocument; affected: string[]; created: Record<string, string> } {
  const roots = rootSelectedIds(doc, ids)
  if (roots.length === 0) return { doc, affected: [], created: {} }
  const count = clamp(Math.round(options.count ?? 1), 1, 20)
  const offsetX = options.offsetX ?? 0
  const offsetY = options.offsetY ?? 0
  const next = copy(doc)
  const affected: string[] = []
  const created: Record<string, string> = {}

  const cloneSubtree = (
    sourceId: string,
    parentId: string | null,
    isRoot: boolean
  ): string | null => {
    const source = next.layers[sourceId]
    if (!source) return null
    const prefix =
      source.type === 'shape' ? 'shape' : source.type === 'text' ? 'text' : 'layer'
    const newId = options.idFactory(prefix)
    const clone = structuredClone(source)
    clone.id = newId
    clone.parentId = parentId
    clone.name = `${source.name.replace(/ 副本$/, '')} 副本`
    if (isRoot) {
      clone.transform = {
        ...clone.transform,
        x: clone.transform.x + offsetX,
        y: clone.transform.y + offsetY
      }
    }
    next.layers[newId] = clone
    if (source.type === 'group') {
      next.children[newId] = []
      const bucket = next.children[newId]
      for (const childId of doc.children[sourceId] ?? []) {
        const clonedChild = cloneSubtree(childId, newId, false)
        if (clonedChild && bucket) bucket.push(clonedChild)
      }
    }
    return newId
  }

  for (const rootId of roots) {
    const source = doc.layers[rootId]
    if (!source) continue
    const parentId = source.parentId
    for (let copy = 0; copy < count; copy += 1) {
      const newId = cloneSubtree(rootId, parentId, true)
      if (!newId) continue
      // 每份副本在根层坐标上继续偏移。
      if (copy > 0) {
        const clone = next.layers[newId]
        if (clone) {
          clone.transform = {
            ...clone.transform,
            x: clone.transform.x + offsetX * copy,
            y: clone.transform.y + offsetY * copy
          }
        }
      }
      const order = parentId === null ? [...next.rootOrder] : [...(next.children[parentId] ?? [])]
      const sourceIndex = order.indexOf(rootId)
      order.splice((sourceIndex < 0 ? order.length : sourceIndex) + 1, 0, newId)
      setOrder(next, parentId, order)
      affected.push(newId)
      created[rootId] = newId
    }
  }
  return { doc: next, affected, created }
}

/** 修改画布尺寸/背景。 */
export function resizeCanvas(
  doc: CanvasDocument,
  input: { width: number; height: number; background?: string }
): CanvasDocument {
  const next = copy(doc)
  next.meta = {
    ...next.meta,
    width: clamp(Math.round(input.width), 64, 16384),
    height: clamp(Math.round(input.height), 64, 16384),
    ...(input.background !== undefined
      ? { background: input.background.slice(0, 1024) }
      : {})
  }
  return next
}

/** 登记资产；已存在时覆盖元数据。 */
export function addAsset(doc: CanvasDocument, asset: CanvasAsset): CanvasDocument {
  const next = copy(doc)
  next.assets[asset.id] = { ...asset }
  return next
}

/** 计算选区的包围盒；无选区时返回 null。 */
export function selectionBounds(
  selection: CanvasSelection
): { x: number; y: number; width: number; height: number } | null {
  if (selection.rect) {
    return {
      x: selection.rect.x,
      y: selection.rect.y,
      width: selection.rect.width,
      height: selection.rect.height
    }
  }
  const points = selection.polygon
  if (!points || points.length === 0) return null
  const xs = points.map((point: CanvasPoint) => point.x)
  const ys = points.map((point: CanvasPoint) => point.y)
  const minX = Math.min(...xs)
  const minY = Math.min(...ys)
  return { x: minX, y: minY, width: Math.max(...xs) - minX, height: Math.max(...ys) - minY }
}

// ------------------------------------------------------------------ 摘要

/** 发给模型的精简图层摘要。 */
export interface LayerSummary {
  id: string
  name: string
  type: CanvasLayer['type']
  parentId: string | null
  /** 遍历序号（0 = 最底层）。 */
  zIndex: number
  /** 分组嵌套深度；根层为 0。 */
  depth: number
  visible: boolean
  locked: boolean
  opacity: number
  blendMode: BlendMode
  box: { x: number; y: number; width: number; height: number }
  /** 组内子层的世界包围盒（box 是组内局部坐标）。 */
  worldBox?: { x: number; y: number; width: number; height: number }
  rotation: number
  clippingMask: boolean
  adjustments: CanvasAdjustments
  shadow?: CanvasShadow
  mask?: { kind: string; invert: boolean; feather: number; enabled: boolean }
  text?: string
  fontFamily?: string
  fontSize?: number
  fontWeight?: number
  color?: string
  align?: CanvasTextLayer['align']
  lineHeight?: number
  letterSpacing?: number
  shape?: CanvasShapeLayer['shape']
  fill?: string
  stroke?: string
  strokeWidth?: number
  radius?: number
  assetId?: string
}

/** 画布摘要：模型与预览自检都使用这一份结构。 */
export interface CanvasSummary {
  width: number
  height: number
  background: string
  selection: CanvasSelection
  rootOrder: string[]
  layers: LayerSummary[]
}

/** 生成精简摘要（不上传像素与完整文档）。 */
export function summarizeDocument(doc: CanvasDocument): CanvasSummary {
  const layers: LayerSummary[] = []
  let sequence = 0
  const walk = (ids: string[], depth: number): void => {
    for (const id of ids) {
      const layer = doc.layers[id]
      if (!layer) continue
      const zIndex = sequence
      sequence += 1
      layers.push({
        id: layer.id,
        name: layer.name,
        type: layer.type,
        parentId: layer.parentId,
        zIndex,
        depth,
        visible: layer.visible,
        locked: layer.locked,
        opacity: Number(layer.opacity.toFixed(2)),
        blendMode: layer.blendMode,
        box: {
          x: Math.round(layer.transform.x),
          y: Math.round(layer.transform.y),
          width: Math.round(layer.transform.width),
          height: Math.round(layer.transform.height)
        },
        ...(layer.parentId
          ? {
              worldBox: (() => {
                const rect = worldRect(doc, layer)
                return {
                  x: Math.round(rect.x),
                  y: Math.round(rect.y),
                  width: Math.round(rect.width),
                  height: Math.round(rect.height)
                }
              })()
            }
          : {}),
        rotation: Math.round(layer.transform.rotation),
        clippingMask: layer.clippingMask,
        adjustments: layer.adjustments,
        ...(layer.shadow
          ? {
              shadow: {
                x: layer.shadow.x,
                y: layer.shadow.y,
                blur: layer.shadow.blur,
                spread: layer.shadow.spread,
                color: layer.shadow.color
              }
            }
          : {}),
        ...(layer.mask
          ? {
              mask: {
                kind: layer.mask.kind,
                invert: layer.mask.invert,
                feather: layer.mask.feather,
                enabled: layer.mask.enabled
              }
            }
          : {}),
        ...(layer.type === 'text'
          ? {
              text: layer.text.slice(0, 200),
              fontFamily: layer.fontFamily,
              fontSize: layer.fontSize,
              fontWeight: layer.fontWeight,
              color: layer.color,
              align: layer.align,
              lineHeight: layer.lineHeight,
              letterSpacing: layer.letterSpacing
            }
          : {}),
        ...(layer.type === 'shape'
          ? {
              shape: layer.shape,
              fill: layer.fill,
              stroke: layer.stroke,
              strokeWidth: layer.strokeWidth,
              radius: layer.radius
            }
          : {}),
        ...(layer.type === 'image' ? { assetId: layer.assetId } : {})
      })
      walk(doc.children[id] ?? [], depth + 1)
    }
  }
  walk(doc.rootOrder, 0)
  return {
    width: doc.meta.width,
    height: doc.meta.height,
    background: doc.meta.background,
    selection: doc.selection,
    rootOrder: [...doc.rootOrder],
    layers
  }
}

/** 把摘要压成一段紧凑文本，作为聊天请求的上下文。 */
export interface SummarizeTextOptions {
  /**
   * 大画布紧凑模式：保留每层 id/名称/类型/世界坐标/父级/文本片段/图片/可见性，
   * 省略字体、填充、阴影、蒙版等细节；完整信息仍可通过非紧凑模式获取。
   */
  compact?: boolean
}

export function summarizeAsText(
  doc: CanvasDocument,
  options: SummarizeTextOptions = {}
): string {
  const summary = summarizeDocument(doc)
  const selected = selectedLayerIds(doc)
  let selectionLine = '当前无选区'
  if (selected.length > 1) {
    const sample = selected.slice(0, 5).join(', ')
    selectionLine = `当前选中 ${selected.length} 个图层：${sample}${selected.length > 5 ? ' …' : ''}`
  } else if (selected.length === 1) {
    selectionLine = `当前选中图层：${selected[0]}`
  }
  const region = summary.selection.rect ?? summary.selection.polygon
  if (region) {
    selectionLine += `；区域选区：${JSON.stringify(region).slice(0, 200)}`
  }

  const lines = [
    `画布 ${summary.width}x${summary.height}，背景 ${summary.background}`,
    selectionLine,
    `图层（底→顶，共 ${summary.layers.length} 层）：`
  ]
  for (const layer of summary.layers) {
    if (options.compact) {
      const box = layer.worldBox ?? layer.box
      const compactParts = [
        layer.id,
        layer.name,
        `[${layer.type}]`,
        `@${box.x},${box.y} ${box.width}x${box.height}`,
        layer.parentId ? `p=${layer.parentId}` : '',
        layer.visible ? '' : 'hidden',
        layer.locked ? 'locked' : '',
        layer.text ? `t=${JSON.stringify(layer.text.slice(0, 32))}` : '',
        layer.assetId ? `a=${layer.assetId}` : ''
      ].filter(Boolean)
      lines.push(`${'  '.repeat(layer.depth)}- ${compactParts.join(' ')}`)
      continue
    }
    const parts = [
      `#${layer.zIndex}`,
      `${layer.id} ${layer.name} [${layer.type}]`,
      layer.parentId ? `parent=${layer.parentId}` : '',
      `box=${layer.box.x},${layer.box.y},${layer.box.width}x${layer.box.height}`,
      layer.worldBox
        ? `world=${layer.worldBox.x},${layer.worldBox.y},${layer.worldBox.width}x${layer.worldBox.height}`
        : '',
      layer.rotation ? `rot=${layer.rotation}` : '',
      layer.opacity !== 1 ? `opacity=${layer.opacity}` : '',
      layer.blendMode !== 'normal' ? `blend=${layer.blendMode}` : '',
      layer.visible ? '' : 'hidden',
      layer.locked ? 'locked' : '',
      layer.clippingMask ? 'clipped' : '',
      layer.text
        ? `font=${layer.fontFamily ?? ''} ${layer.fontSize ?? ''}/${layer.fontWeight ?? ''} color=${layer.color ?? ''} lh=${layer.lineHeight ?? ''} ls=${layer.letterSpacing ?? ''} align=${layer.align ?? ''} text=${JSON.stringify(layer.text.slice(0, 160))}`
        : '',
      layer.shape ? `shape=${layer.shape}` : '',
      layer.fill ? `fill=${layer.fill.slice(0, 80)}` : '',
      layer.strokeWidth && layer.stroke
        ? `stroke=${layer.stroke.slice(0, 40)} ${layer.strokeWidth}px`
        : '',
      layer.radius ? `radius=${layer.radius}` : '',
      layer.assetId ? `asset=${layer.assetId}` : '',
      layer.shadow
        ? `shadow=${layer.shadow.x},${layer.shadow.y},${layer.shadow.blur},${layer.shadow.spread}`
        : '',
      hasAdjustments(layer.adjustments) ? 'adjusted' : '',
      layer.mask ? `mask=${layer.mask.kind}` : ''
    ].filter(Boolean)
    lines.push(`${'  '.repeat(layer.depth)}- ${parts.join(' ')}`)
  }
  const assets = Object.values(doc.assets)
  if (assets.length > 0) {
    lines.push(`可用素材（image 图层的 assetId）：`)
    for (const asset of assets) {
      const size = asset.width && asset.height ? `${asset.width}x${asset.height}` : '尺寸未知'
      lines.push(
        `- ${asset.id} ${asset.name ? `"${asset.name}" ` : ''}${asset.kind} ${size} ${asset.mime}`
      )
    }
  } else {
    lines.push('可用素材：无（image 图层需要先上传或生成图片）')
  }
  return lines.join('\n')
}

/** 一处重叠。 */
export interface CanvasOverlapIssue {
  a: { id: string; name: string }
  b: { id: string; name: string }
  rect: CanvasRect
  area: number
}

/** 一个越界图层。 */
export interface CanvasOffCanvasIssue {
  id: string
  name: string
  rect: CanvasRect
}

/** 画布布局审计结果。 */
export interface CanvasLayoutAudit {
  overlaps: CanvasOverlapIssue[]
  offCanvas: CanvasOffCanvasIssue[]
  overlapCount: number
  offCanvasCount: number
}

export interface CanvasLayoutAuditOptions {
  /** 忽略小于该面积（px²）的重叠；默认 4。 */
  minOverlapArea?: number
  /** 每类问题最多返回多少条；默认 20。 */
  limit?: number
}

/** 判断 outer 是否完整包含 inner（1px 容差）。 */
function containsRect(outer: CanvasRect, inner: CanvasRect): boolean {
  return (
    outer.x <= inner.x + 1 &&
    outer.y <= inner.y + 1 &&
    outer.x + outer.width >= inner.x + inner.width - 1 &&
    outer.y + outer.height >= inner.y + inner.height - 1
  )
}

/**
 * 检测画布布局的几何问题：同层可见图层的重叠与越界。
 *
 * 只比较同深度图层，避免祖先/后代误报；忽略覆盖整张画布的背景层、
 * 裁剪蒙版，以及“大形状/大图片完整包住小图层”的刻意包含。
 */
export function auditCanvasLayout(
  doc: CanvasDocument,
  options: CanvasLayoutAuditOptions = {}
): CanvasLayoutAudit {
  const minOverlapArea = options.minOverlapArea ?? 4
  const limit = options.limit ?? 20
  const canvasArea = doc.meta.width * doc.meta.height
  const depthCache = new Map<string, number>()
  const depthOf = (id: string): number => {
    const cached = depthCache.get(id)
    if (cached !== undefined) return cached
    let depth = 0
    let parent = doc.layers[id]?.parentId ?? null
    while (parent) {
      depth += 1
      parent = doc.layers[parent]?.parentId ?? null
    }
    depthCache.set(id, depth)
    return depth
  }

  const candidates: Array<{
    id: string
    name: string
    type: string
    rect: CanvasRect
    depth: number
  }> = []
  for (const layer of Object.values(doc.layers)) {
    if (layer.type === 'group') continue
    if (!isEffectivelyVisible(doc, layer.id)) continue
    if (layer.clippingMask) continue
    if (layer.transform.width <= 0 || layer.transform.height <= 0) continue
    const rect = worldRect(doc, layer)
    const area = rect.width * rect.height
    // 覆盖整张画布的背景层会与所有图层相交，直接跳过。
    if (
      canvasArea > 0 &&
      area >= canvasArea * 0.9 &&
      rect.x <= 1 &&
      rect.y <= 1 &&
      rect.x + rect.width >= doc.meta.width - 1 &&
      rect.y + rect.height >= doc.meta.height - 1
    ) {
      continue
    }
    candidates.push({
      id: layer.id,
      name: layer.name,
      type: layer.type,
      rect,
      depth: depthOf(layer.id)
    })
  }

  const overlaps: CanvasOverlapIssue[] = []
  for (let i = 0; i < candidates.length; i += 1) {
    const a = candidates[i]!
    for (let j = i + 1; j < candidates.length; j += 1) {
      const b = candidates[j]!
      if (a.depth !== b.depth) continue
      const left = Math.max(a.rect.x, b.rect.x)
      const top = Math.max(a.rect.y, b.rect.y)
      const right = Math.min(
        a.rect.x + a.rect.width,
        b.rect.x + b.rect.width
      )
      const bottom = Math.min(
        a.rect.y + a.rect.height,
        b.rect.y + b.rect.height
      )
      const width = right - left
      const height = bottom - top
      if (width <= 0 || height <= 0) continue
      const area = width * height
      if (area < minOverlapArea) continue
      // 按钮文字/卡片内文字这类“大图层完整包住小图层”不算问题。
      if (
        (containsRect(a.rect, b.rect) &&
          (a.type === 'shape' || a.type === 'image')) ||
        (containsRect(b.rect, a.rect) &&
          (b.type === 'shape' || b.type === 'image'))
      ) {
        continue
      }
      overlaps.push({
        a: { id: a.id, name: a.name },
        b: { id: b.id, name: b.name },
        rect: { x: left, y: top, width, height },
        area
      })
    }
  }
  overlaps.sort((x, y) => y.area - x.area)

  const offCanvas: CanvasOffCanvasIssue[] = []
  for (const item of candidates) {
    const { rect } = item
    if (
      rect.x < -1 ||
      rect.y < -1 ||
      rect.x + rect.width > doc.meta.width + 1 ||
      rect.y + rect.height > doc.meta.height + 1
    ) {
      offCanvas.push({ id: item.id, name: item.name, rect })
    }
  }

  return {
    overlaps: overlaps.slice(0, limit),
    offCanvas: offCanvas.slice(0, limit),
    overlapCount: overlaps.length,
    offCanvasCount: offCanvas.length
  }
}

/** 是否设置了任意非中性调色。 */
export function hasAdjustments(adjustments: CanvasAdjustments): boolean {
  return (Object.keys(NEUTRAL_ADJUSTMENTS) as (keyof CanvasAdjustments)[]).some(
    (key) => adjustments[key] !== NEUTRAL_ADJUSTMENTS[key]
  )
}

// ------------------------------------------------------------------ 布局生成

/** 布局生成参数；所有字段可选，缺省时使用安全默认值。 */
export interface LayoutSpec {
  width?: number
  height?: number
  background?: string
  palette?: string[]
  headline?: string
  subhead?: string
  accent?: string
  /** 是否清空现有图层（默认 true）。 */
  replace?: boolean
}

/**
 * 生成一个确定性的初始构图：背景、标题、副标题、强调条与三张卡片。
 * 不生成像素，也不调用模型。
 */
export function generateLayout(
  doc: CanvasDocument,
  spec: LayoutSpec = {},
  idFactory: (prefix?: string) => string = newId
): CanvasDocument {
  const width = clamp(Math.round(spec.width ?? doc.meta.width), 64, 16384)
  const height = clamp(Math.round(spec.height ?? doc.meta.height), 64, 16384)
  const background = spec.background ?? doc.meta.background ?? '#ffffff'
  const palette =
    spec.palette && spec.palette.length > 0
      ? spec.palette
      : ['#f97316', '#22d3ee', '#a78bfa']
  const accent = spec.accent ?? palette[0] ?? '#f97316'
  const headline = spec.headline ?? '为你的想法设计一个页面'
  const subhead = spec.subhead ?? '标题、正文与卡片都可以继续编辑'

  const next = copy(doc)
  next.meta = { ...next.meta, width, height, background }
  if (spec.replace !== false) {
    next.rootOrder = []
    next.children = {}
    next.layers = {}
    next.selection = { layerId: null, feather: 0 }
  }

  const margin = Math.round(width * 0.07)
  const cardGap = Math.round(width * 0.02)
  const cardWidth = Math.floor((width - margin * 2 - cardGap * 2) / 3)
  const cardHeight = Math.round(height * 0.26)
  const cardY = height - margin - cardHeight

  let result = next
  // 背景色块（便于后续独立调整）。
  const bg = createShapeLayer(idFactory('bg'), 'rect', {
    name: '背景',
    transform: { x: 0, y: 0, width, height },
    fill: background
  })
  result = addLayer(result, bg)

  const bar = createShapeLayer(idFactory('bar'), 'rect', {
    name: '强调条',
    transform: { x: margin, y: Math.round(height * 0.18), width: Math.round(width * 0.12), height: 10 },
    fill: accent,
    radius: 5
  })
  result = addLayer(result, bar)

  const title = createTextLayer(idFactory('text'), headline, {
    name: '标题',
    transform: {
      x: margin,
      y: Math.round(height * 0.24),
      width: width - margin * 2,
      height: Math.round(height * 0.2)
    },
    fontSize: Math.round(width * 0.06),
    fontWeight: 700,
    color: readableTextColor(background),
    lineHeight: 1.1
  })
  result = addLayer(result, title)

  const subtitle = createTextLayer(idFactory('text'), subhead, {
    name: '副标题',
    transform: {
      x: margin,
      y: Math.round(height * 0.46),
      width: Math.round(width * 0.62),
      height: Math.round(height * 0.12)
    },
    fontSize: Math.round(width * 0.024),
    fontWeight: 400,
    color: mutedTextColor(background),
    lineHeight: 1.4
  })
  result = addLayer(result, subtitle)

  for (let index = 0; index < 3; index += 1) {
    const color = palette[index % palette.length] ?? accent
    const card = createShapeLayer(idFactory('card'), 'rect', {
      name: `卡片 ${index + 1}`,
      transform: {
        x: margin + index * (cardWidth + cardGap),
        y: cardY,
        width: cardWidth,
        height: cardHeight
      },
      fill: color,
      radius: Math.round(width * 0.012),
      opacity: 0.92
    })
    result = addLayer(result, card)
  }
  return result
}
