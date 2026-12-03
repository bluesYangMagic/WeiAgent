/**
 * 画布工具的声明与执行。
 *
 * 模型只负责"改什么"，像素与文档结构由这里确定性地执行；所有操作都走
 * `@shared/lib/canvas-ops`，与渲染层的手动编辑共用同一套语义。
 */
import type {
  CanvasAdjustments,
  CanvasAsset,
  CanvasDocument,
  CanvasImageLayer,
  CanvasMask,
  CanvasShadow,
  CanvasShapeLayer,
  CanvasTextLayer
} from '@shared/domain/canvas'
import { BLEND_MODES, parseCanvasDocument } from '@shared/domain/canvas'
import {
  addAsset,
  addLayer,
  adjustLayer,
  alignLayers,
  applyMask,
  auditCanvasLayout,
  clamp,
  createGroupLayer,
  createImageLayer,
  createShapeLayer,
  createTextLayer,
  distributeLayers,
  duplicateLayers,
  groupLayers,
  moveLayer,
  newId,
  removeLayer,
  resizeCanvas,
  rootSelectedIds,
  selectionBounds,
  setSelection,
  summarizeAsText,
  ungroupLayer,
  updateLayer,
  updateLayerProps
} from '@shared/lib/canvas-ops'

/** OpenAI function 定义。 */
export interface ToolDefinition {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: Record<string, unknown>
  }
}

/** 工具执行失败；调用方会把它转成 `ok:false` 的工具结果。 */
export class CanvasToolError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message)
  }
}

/** 局部重绘回调：返回新资产并把图层加回文档。 */
export interface InpaintOutcome {
  asset: CanvasAsset
  /** 选区包围盒（画布坐标），用于放置新图层。 */
  bounds: { x: number; y: number; width: number; height: number }
}

/** 工具执行上下文。 */
export interface CanvasToolContext {
  workspaceId: string
  doc: CanvasDocument
  /** 局部重绘；未配置图像模型时为 undefined。 */
  inpaint?: (input: {
    prompt: string
    layerId?: string
    feather?: number
  }) => Promise<InpaintOutcome>
  /** 识别图片素材；未配置视觉模型时为 undefined。 */
  describeAsset?: (input: {
    assetId: string
    instruction?: string
  }) => Promise<{ text: string }>
  /** 生成新图层 ID。 */
  idFactory?: (prefix?: string) => string
}

/** 执行结果。 */
export interface ToolExecution {
  doc: CanvasDocument
  affected: string[]
  /** 是否修改了画布内容；只读工具（state / selection）为 false。 */
  mutated: boolean
  /** 附加在结果 JSON 里的字段。 */
  data: Record<string, unknown>
}

function fn(
  name: string,
  description: string,
  properties: Record<string, unknown>,
  required: string[] = []
): ToolDefinition {
  return {
    type: 'function',
    function: {
      name,
      description,
      parameters: { type: 'object', properties, required }
    }
  }
}

const transformProps = {
  x: { type: 'number', description: '左上角 X（画布像素）' },
  y: { type: 'number', description: '左上角 Y（画布像素）' },
  width: { type: 'number', description: '宽度（像素）' },
  height: { type: 'number', description: '高度（像素）' },
  rotation: { type: 'number', description: '旋转角度（度）' },
  scaleX: { type: 'number', description: 'X 缩放' },
  scaleY: { type: 'number', description: 'Y 缩放' }
}

const adjustmentsProps = {
  brightness: { type: 'number', description: '-100..100' },
  contrast: { type: 'number', description: '-100..100' },
  saturation: { type: 'number', description: '-100..100' },
  hue: { type: 'number', description: '-180..180（度）' },
  temperature: { type: 'number', description: '-100（冷）..100（暖）' },
  exposure: { type: 'number', description: '-100..100' },
  blur: { type: 'number', description: '0..50（像素）' }
}

const maskProps = {
  kind: { type: 'string', enum: ['linear', 'radial', 'polygon', 'asset'] },
  angle: { type: 'number', description: '线性渐变角度（度）' },
  start: { type: 'number', description: '0..1' },
  end: { type: 'number', description: '0..1' },
  invert: { type: 'boolean' },
  feather: { type: 'number', description: '羽化像素' },
  enabled: { type: 'boolean' },
  points: {
    type: 'array',
    description: '多边形蒙版顶点（画布坐标）',
    items: {
      type: 'object',
      properties: { x: { type: 'number' }, y: { type: 'number' } },
      required: ['x', 'y']
    }
  }
}

/** 暴露给模型的画布工具。 */
export const CANVAS_TOOL_DEFINITIONS: ToolDefinition[] = [
  fn(
    'canvas_state',
    '读取当前画布的图层摘要与选区，并返回 layoutIssues（同层图层重叠，最多 20 条）与 offCanvas（越界图层）。修改布局/间隙前先用它定位问题图层。',
    {}
  ),
  fn(
    'canvas_compose',
    '按完整图层列表一次性构建画布（整页设计的首选工具）。每个图层给出 type 与 x/y/width/height；shape 用 fill/radius，text 用 text/fontSize/color/align，image 用 assetId。单次最多 40 层，整批校验，任何一层非法都会整批拒绝并返回层下标。',
    {
      canvas: {
        type: 'object',
        description: '画布尺寸与背景（可选）',
        properties: {
          width: { type: 'number' },
          height: { type: 'number' },
          background: { type: 'string', description: 'CSS 颜色或渐变' }
        }
      },
      replace: {
        type: 'boolean',
        description: '是否清空现有图层；空画布默认 true，非空默认 false'
      },
      layers: {
        type: 'array',
        description: '自底向顶的图层列表',
        items: {
          type: 'object',
          properties: {
            type: { type: 'string', enum: ['shape', 'text', 'image', 'group'] },
            name: { type: 'string' },
            x: { type: 'number' },
            y: { type: 'number' },
            width: { type: 'number' },
            height: { type: 'number' },
            rotation: { type: 'number' },
            opacity: { type: 'number' },
            blendMode: { type: 'string', enum: [...BLEND_MODES] },
            clippingMask: { type: 'boolean' },
            visible: { type: 'boolean' },
            // shape
            shape: { type: 'string', enum: ['rect', 'ellipse', 'line'] },
            fill: { type: 'string' },
            stroke: { type: 'string' },
            strokeWidth: { type: 'number' },
            radius: { type: 'number' },
            // text
            text: { type: 'string' },
            fontSize: { type: 'number' },
            fontWeight: { type: 'number' },
            color: { type: 'string' },
            align: { type: 'string', enum: ['left', 'center', 'right'] },
            lineHeight: { type: 'number' },
            letterSpacing: { type: 'number' },
            fontFamily: { type: 'string' },
            shadow: {
              type: ['object', 'null'],
              properties: {
                x: { type: 'number' },
                y: { type: 'number' },
                blur: { type: 'number' },
                spread: { type: 'number' },
                color: { type: 'string' }
              }
            },
            // image
            assetId: { type: 'string' }
          },
          required: ['type']
        }
      }
    },
    ['layers']
  ),
  fn(
    'canvas_describe_asset',
    '识别画布素材或图片图层的视觉内容（布局、配色、文字、组件与风格）。只读，不修改画布。',
    {
      assetId: {
        type: 'string',
        description: '素材 ID；见画布摘要的可用素材或 image 图层'
      },
      instruction: {
        type: 'string',
        description: '可选的额外识别要求'
      }
    },
    ['assetId']
  ),
  fn(
    'canvas_add_layer',
    '新增单个图层。必须给出完整 transform（x/y/width/height）。type=shape 用 shape/fill；type=text 必须有非空 text；type=image 需要 assetId；type=group 用于分组。',
    {
      type: { type: 'string', enum: ['shape', 'text', 'image', 'group'] },
      name: { type: 'string' },
      parentId: { type: 'string', description: '父分组 ID；省略则放在根层级' },
      index: { type: 'number', description: '插入位置（0 为最底层）' },
      transform: { type: 'object', properties: transformProps },
      opacity: { type: 'number' },
      blendMode: { type: 'string', enum: [...BLEND_MODES] },
      clippingMask: { type: 'boolean' },
      visible: { type: 'boolean' },
      locked: { type: 'boolean' },
      shadow: {
        type: ['object', 'null'],
        properties: {
          x: { type: 'number' },
          y: { type: 'number' },
          blur: { type: 'number' },
          spread: { type: 'number' },
          color: { type: 'string' }
        }
      },
      adjustments: { type: 'object', properties: adjustmentsProps },
      // shape
      shape: { type: 'string', enum: ['rect', 'ellipse', 'line'] },
      fill: { type: 'string' },
      stroke: { type: 'string' },
      strokeWidth: { type: 'number' },
      radius: { type: 'number' },
      // text
      text: { type: 'string' },
      fontSize: { type: 'number' },
      fontWeight: { type: 'number' },
      color: { type: 'string' },
      align: { type: 'string', enum: ['left', 'center', 'right'] },
      lineHeight: { type: 'number' },
      letterSpacing: { type: 'number' },
      fontFamily: { type: 'string' },
      // image
      assetId: { type: 'string' }
    },
    ['type', 'transform']
  ),
  fn(
    'canvas_update_layer',
    '更新图层：几何、透明度、混合模式、可见性、锁定、裁剪蒙版、名称，以及文字/填充等内容属性。文字内容用 text/fontSize/fontWeight/color/align；形状用 fill/stroke/radius；图片可用 assetId 换图。',
    {
      layerId: { type: 'string' },
      transform: { type: 'object', properties: transformProps },
      opacity: { type: 'number' },
      blendMode: { type: 'string', enum: [...BLEND_MODES] },
      visible: { type: 'boolean' },
      locked: { type: 'boolean' },
      clippingMask: { type: 'boolean' },
      name: { type: 'string' },
      // text
      text: { type: 'string' },
      fontSize: { type: 'number' },
      fontWeight: { type: 'number' },
      color: { type: 'string' },
      align: { type: 'string', enum: ['left', 'center', 'right'] },
      lineHeight: { type: 'number' },
      letterSpacing: { type: 'number' },
      fontFamily: { type: 'string' },
      // shape
      fill: { type: 'string' },
      stroke: { type: 'string' },
      strokeWidth: { type: 'number' },
      radius: { type: 'number' },
      // image
      assetId: { type: 'string' },
      shadow: {
        type: ['object', 'null'],
        description: '阴影；传 null 删除',
        properties: {
          x: { type: 'number' },
          y: { type: 'number' },
          blur: { type: 'number' },
          spread: { type: 'number' },
          color: { type: 'string' }
        }
      }
    },
    ['layerId']
  ),
  fn(
    'canvas_align',
    '对齐多个图层。relativeTo=canvas 时对齐画布边缘/中心，否则对齐这些图层的包围盒。只改位置。',
    {
      layerIds: {
        type: 'array',
        items: { type: 'string' },
        description: '要移动的图层 ID'
      },
      mode: {
        type: 'string',
        enum: ['left', 'hcenter', 'right', 'top', 'vcenter', 'bottom']
      },
      relativeTo: {
        type: 'string',
        enum: ['canvas', 'selection'],
        description: '默认 selection'
      }
    },
    ['layerIds', 'mode']
  ),
  fn(
    'canvas_distribute',
    '把三个以上图层等距分布（保持首尾不动）。',
    {
      layerIds: { type: 'array', items: { type: 'string' } },
      axis: { type: 'string', enum: ['horizontal', 'vertical'] }
    },
    ['layerIds', 'axis']
  ),
  fn(
    'canvas_batch_update',
    '批量修改图层：用 layerIds 或 where{type,nameContains} 选择，patch 与 canvas_update_layer 的字段一致。适合“把所有卡片改圆角/统一字号/换配色”。整批原子执行。',
    {
      layerIds: { type: 'array', items: { type: 'string' } },
      where: {
        type: 'object',
        description: '按类型或名称筛选；与 layerIds 二选一',
        properties: {
          type: { type: 'string', enum: ['shape', 'text', 'image', 'group'] },
          nameContains: { type: 'string' }
        }
      },
      patch: {
        type: 'object',
        properties: {
          transform: { type: 'object', properties: transformProps },
          opacity: { type: 'number' },
          blendMode: { type: 'string', enum: [...BLEND_MODES] },
          visible: { type: 'boolean' },
          locked: { type: 'boolean' },
          name: { type: 'string' },
          text: { type: 'string' },
          fontSize: { type: 'number' },
          fontWeight: { type: 'number' },
          color: { type: 'string' },
          align: { type: 'string', enum: ['left', 'center', 'right'] },
          lineHeight: { type: 'number' },
          letterSpacing: { type: 'number' },
          fontFamily: { type: 'string' },
          shape: { type: 'string', enum: ['rect', 'ellipse', 'line'] },
          fill: { type: 'string' },
          stroke: { type: 'string' },
          strokeWidth: { type: 'number' },
          radius: { type: 'number' },
          shadow: {
            type: ['object', 'null'],
            properties: {
              x: { type: 'number' },
              y: { type: 'number' },
              blur: { type: 'number' },
              spread: { type: 'number' },
              color: { type: 'string' }
            }
          }
        }
      }
    },
    ['patch']
  ),
  fn(
    'canvas_duplicate',
    '复制图层（含分组子层），可按偏移与份数重复。',
    {
      layerIds: { type: 'array', items: { type: 'string' } },
      offsetX: { type: 'number', description: '默认 16' },
      offsetY: { type: 'number', description: '默认 16' },
      count: { type: 'number', description: '每层份数 1..20' }
    },
    ['layerIds']
  ),
  fn(
    'canvas_group',
    '把同一层级的多个图层组合，组的位置取世界包围盒。',
    {
      layerIds: { type: 'array', items: { type: 'string' } },
      name: { type: 'string' }
    },
    ['layerIds']
  ),
  fn(
    'canvas_ungroup',
    '取消组合；子层保持世界位置并上移到组的父级。',
    { groupId: { type: 'string' } },
    ['groupId']
  ),
  fn(
    'canvas_resize',
    '修改画布尺寸与背景（不缩放已有图层）。',
    {
      width: { type: 'number' },
      height: { type: 'number' },
      background: { type: 'string', description: 'CSS 颜色或渐变' }
    },
    ['width', 'height']
  ),
  fn(
    'canvas_reorder_layer',
    '调整图层层级：可移动到指定父分组与位置（0 为最底层）。',
    {
      layerId: { type: 'string' },
      parentId: { type: 'string', description: '目标父分组；null 表示根层级' },
      index: { type: 'number' }
    },
    ['layerId']
  ),
  fn(
    'canvas_delete_layer',
    '删除图层及其所有子层。',
    { layerId: { type: 'string' } },
    ['layerId']
  ),
  fn(
    'canvas_adjust_layer',
    '增量更新图层的非破坏性调色；reset=true 时恢复中性。',
    {
      layerId: { type: 'string' },
      adjustments: { type: 'object', properties: adjustmentsProps },
      reset: { type: 'boolean' }
    },
    ['layerId']
  ),
  fn(
    'canvas_apply_mask',
    '给图层应用/替换蒙版，或反转/移除蒙版。remove=true 移除；invert=true 反转。',
    {
      layerId: { type: 'string' },
      mask: { type: 'object', properties: maskProps },
      remove: { type: 'boolean' },
      invert: { type: 'boolean' }
    },
    ['layerId']
  ),
  fn(
    'canvas_set_selection',
    '设置当前选区（矩形或多边形），用于局部重绘。layerId 可同时选中图层。',
    {
      layerId: { type: ['string', 'null'] },
      layerIds: {
        type: 'array',
        items: { type: 'string' },
        description: '多选图层；与 layerId 二选一'
      },
      rect: {
        type: 'object',
        properties: {
          x: { type: 'number' },
          y: { type: 'number' },
          width: { type: 'number' },
          height: { type: 'number' }
        }
      },
      polygon: {
        type: 'array',
        items: {
          type: 'object',
          properties: { x: { type: 'number' }, y: { type: 'number' } },
          required: ['x', 'y']
        }
      },
      feather: { type: 'number' }
    }
  ),
  fn(
    'canvas_inpaint_selection',
    '基于当前选区做蒙版局部重绘，生成一个新图层。没有选区时拒绝。',
    {
      prompt: { type: 'string', description: '重绘内容描述' },
      feather: { type: 'number', description: '边缘羽化像素' }
    },
    ['prompt']
  )
]

// ------------------------------------------------------------------ 参数工具

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new CanvasToolError('invalid_arguments', '参数必须是对象')
  }
  return value as Record<string, unknown>
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function stringOr(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function booleanOr(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

function requiredString(args: Record<string, unknown>, key: string): string {
  const value = args[key]
  if (typeof value !== 'string' || value.length === 0) {
    throw new CanvasToolError('invalid_arguments', `缺少参数：${key}`)
  }
  return value
}

function requireLayer(doc: CanvasDocument, id: string) {
  const layer = doc.layers[id]
  if (!layer) throw new CanvasToolError('layer_not_found', `图层不存在：${id}`)
  return layer
}

/** snake_case → camelCase；模型经常混用两种写法。 */
function camelCase(key: string): string {
  return key.replace(/_([a-z])/g, (_match, char: string) => char.toUpperCase())
}

/**
 * 规范化工具参数。
 *
 * - 接受 snake_case 别名（`font_size` → `fontSize`）；
 * - `null` 对已知键保留（`parentId: null` 表示根层级），未知键的 null 直接忽略；
 * - 只对**非空未知键**报错，避免模型写 `extra: null` 就整轮失败。
 */
function assertKnownKeys(
  raw: Record<string, unknown>,
  allowed: readonly string[],
  tool: string
): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  const unknown: string[] = []
  for (const [rawKey, value] of Object.entries(raw)) {
    const key = camelCase(rawKey)
    if (!allowed.includes(key)) {
      if (value !== null && value !== undefined) unknown.push(rawKey)
      continue
    }
    result[key] = value
  }
  if (unknown.length > 0) {
    throw new CanvasToolError(
      'invalid_arguments',
      `${tool} 不支持参数：${unknown.join(', ')}；可用参数：${allowed.join(', ')}`
    )
  }
  return result
}

/** 必填的有限数值。 */
function requiredFinite(args: Record<string, unknown>, key: string): number {
  const value = args[key]
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new CanvasToolError('invalid_arguments', `参数 ${key} 必须是有限数值`)
  }
  return value
}

/** 解析并校验图层变换；尺寸必须为正。 */
function requiredTransform(args: Record<string, unknown>): {
  x: number
  y: number
  width: number
  height: number
  rotation?: number
  scaleX?: number
  scaleY?: number
} {
  if (!args.transform || typeof args.transform !== 'object' || Array.isArray(args.transform)) {
    throw new CanvasToolError(
      'invalid_arguments',
      '缺少 transform；必须包含 x/y/width/height'
    )
  }
  const raw = args.transform as Record<string, unknown>
  const x = requiredFinite(raw, 'x')
  const y = requiredFinite(raw, 'y')
  const width = requiredFinite(raw, 'width')
  const height = requiredFinite(raw, 'height')
  if (width <= 0 || height <= 0) {
    throw new CanvasToolError('invalid_arguments', 'transform.width/height 必须大于 0')
  }
  return {
    x,
    y,
    width,
    height,
    rotation: optionalNumber(raw.rotation),
    scaleX: optionalNumber(raw.scaleX),
    scaleY: optionalNumber(raw.scaleY)
  }
}

/** 图层/画布允许的键集合。 */
const COMPOSE_KEYS = [
  'canvas',
  'replace',
  'layers',
  // design-spec 里的同义字段：计划模式输出 sections，执行时可直接透传。
  'sections',
  'palette'
] as const

const LAYER_SPEC_KEYS = [
  'type',
  'name',
  // design-spec 用 role / copy 标注区块与文案；分别作为 name / text 的回退。
  'role',
  'copy',
  'x',
  'y',
  'width',
  'height',
  'rotation',
  'scaleX',
  'scaleY',
  'opacity',
  'blendMode',
  'clippingMask',
  'visible',
  'locked',
  'shape',
  'fill',
  'stroke',
  'strokeWidth',
  'radius',
  'text',
  'fontSize',
  'fontWeight',
  'color',
  'align',
  'lineHeight',
  'letterSpacing',
  'fontFamily',
  'shadow',
  'assetId'
] as const

const ADD_LAYER_KEYS = [
  'type',
  'name',
  'parentId',
  'index',
  'transform',
  'opacity',
  'blendMode',
  'clippingMask',
  'visible',
  'locked',
  'shadow',
  'adjustments',
  'shape',
  'fill',
  'stroke',
  'strokeWidth',
  'radius',
  'text',
  'fontSize',
  'fontWeight',
  'color',
  'align',
  'lineHeight',
  'letterSpacing',
  'fontFamily',
  'assetId'
] as const

const UPDATE_LAYER_KEYS = [
  'layerId',
  'transform',
  'opacity',
  'blendMode',
  'visible',
  'locked',
  'clippingMask',
  'name',
  'text',
  'fontSize',
  'fontWeight',
  'color',
  'align',
  'lineHeight',
  'letterSpacing',
  'fontFamily',
  'shape',
  'fill',
  'stroke',
  'strokeWidth',
  'radius',
  'assetId',
  'shadow'
] as const

const DESCRIBE_KEYS = ['assetId', 'instruction'] as const
const ALIGN_KEYS = ['layerIds', 'mode', 'relativeTo'] as const
const DISTRIBUTE_KEYS = ['layerIds', 'axis'] as const
const BATCH_KEYS = ['layerIds', 'where', 'patch'] as const
const DUPLICATE_KEYS = ['layerIds', 'offsetX', 'offsetY', 'count'] as const
const GROUP_KEYS = ['layerIds', 'name'] as const
const UNGROUP_KEYS = ['groupId'] as const
const RESIZE_KEYS = ['width', 'height', 'background'] as const

const REORDER_KEYS = ['layerId', 'parentId', 'index'] as const
const DELETE_KEYS = ['layerId'] as const
const ADJUST_KEYS = ['layerId', 'adjustments', 'reset'] as const
const MASK_KEYS = ['layerId', 'mask', 'remove', 'invert'] as const
const SELECTION_KEYS = [
  'layerId',
  'layerIds',
  'rect',
  'polygon',
  'feather'
] as const
const INPAINT_KEYS = ['prompt', 'layerId', 'feather'] as const

function alignOf(value: unknown): 'left' | 'center' | 'right' | undefined {
  return value === 'center' || value === 'right' || value === 'left' ? value : undefined
}

function blendModeOf(value: unknown) {
  return typeof value === 'string' && (BLEND_MODES as readonly string[]).includes(value)
    ? (value as (typeof BLEND_MODES)[number])
    : undefined
}

/** 校验图片素材存在。 */
function requireAsset(doc: CanvasDocument, assetId: string): void {
  if (!doc.assets[assetId]) {
    throw new CanvasToolError(
      'asset_not_found',
      `素材不存在：${assetId}；可用素材：${Object.keys(doc.assets).join(', ') || '无'}`
    )
  }
}

/** 校验文本非空。 */
function requireText(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new CanvasToolError('invalid_arguments', 'text 图层必须提供非空 text')
  }
  return value
}

/** 解析阴影；undefined=不改，null=删除。 */
function shadowFrom(value: unknown): CanvasShadow | null | undefined {
  if (value === undefined) return undefined
  if (value === null) return null
  const raw = record(value)
  return {
    x: clamp(numberOr(raw.x, 0), -10000, 10000),
    y: clamp(numberOr(raw.y, 0), -10000, 10000),
    blur: clamp(numberOr(raw.blur, 0), 0, 500),
    spread: clamp(numberOr(raw.spread, 0), -500, 500),
    color: stringOr(raw.color, '#00000080').slice(0, 256)
  }
}

/** 新建图层时使用的阴影（null 视为无）。 */
function shadowInit(value: unknown): CanvasShadow | undefined {
  const shadow = shadowFrom(value)
  return shadow ?? undefined
}

/** 校验并去重图层 ID 列表。 */
function layerIdsFrom(doc: CanvasDocument, value: unknown): string[] {
  if (!Array.isArray(value)) {
    throw new CanvasToolError('invalid_arguments', 'layerIds 必须是数组')
  }
  const ids = [
    ...new Set(value.filter((id): id is string => typeof id === 'string'))
  ]
  if (ids.length === 0) {
    throw new CanvasToolError('invalid_arguments', 'layerIds 不能为空')
  }
  const missing = ids.filter((id) => !doc.layers[id])
  if (missing.length > 0) {
    throw new CanvasToolError('layer_not_found', `图层不存在：${missing.join(', ')}`)
  }
  return ids
}

/**
 * 应用通用 + 内容属性补丁；单层更新与批量更新共用。
 *
 * 与目标图层类型不符的内容字段会被忽略（例如对文字传 fill 会映射为 color），
 * 避免批量改版时因混合类型整批失败。
 */
function applyLayerPatch(
  doc: CanvasDocument,
  layerId: string,
  source: Record<string, unknown>
): CanvasDocument {
  const layer = requireLayer(doc, layerId)
  const patch: Parameters<typeof updateLayer>[2] = {}
  if (source.transform !== undefined && source.transform !== null) {
    const t = record(source.transform)
    patch.transform = {
      x: optionalNumber(t.x),
      y: optionalNumber(t.y),
      width: optionalNumber(t.width),
      height: optionalNumber(t.height),
      rotation: optionalNumber(t.rotation),
      scaleX: optionalNumber(t.scaleX),
      scaleY: optionalNumber(t.scaleY)
    }
  }
  if (source.opacity !== undefined) patch.opacity = clamp(numberOr(source.opacity, 1), 0, 1)
  if (source.visible !== undefined) patch.visible = booleanOr(source.visible, true)
  if (source.locked !== undefined) patch.locked = booleanOr(source.locked, false)
  if (source.clippingMask !== undefined) {
    patch.clippingMask = booleanOr(source.clippingMask, false)
  }
  if (source.name !== undefined) patch.name = stringOr(source.name).slice(0, 200)
  const blend = blendModeOf(source.blendMode)
  if (blend) patch.blendMode = blend
  const shadow = shadowFrom(source.shadow)
  if (shadow !== undefined) patch.shadow = shadow
  let next = updateLayer(doc, layerId, patch)

  const props: Partial<CanvasTextLayer> &
    Partial<CanvasShapeLayer> &
    Partial<CanvasImageLayer> = {}
  if (layer.type === 'text') {
    if (source.text !== undefined) props.text = requireText(source.text).slice(0, 5000)
    if (source.fontSize !== undefined) {
      props.fontSize = Math.round(clamp(numberOr(source.fontSize, 48), 1, 1000))
    }
    if (source.fontWeight !== undefined) {
      props.fontWeight = Math.round(clamp(numberOr(source.fontWeight, 600), 100, 900))
    }
    const color = optionalString(source.color) ?? optionalString(source.fill)
    if (color) props.color = color.slice(0, 256)
    if (source.align !== undefined) props.align = alignOf(source.align)
    if (source.lineHeight !== undefined) {
      props.lineHeight = clamp(numberOr(source.lineHeight, 1.2), 0.5, 4)
    }
    if (source.letterSpacing !== undefined) {
      props.letterSpacing = clamp(numberOr(source.letterSpacing, 0), -20, 100)
    }
    if (source.fontFamily !== undefined) {
      props.fontFamily = optionalString(source.fontFamily)?.slice(0, 200)
    }
  } else if (layer.type === 'shape') {
    if (source.shape !== undefined) {
      if (source.shape !== 'rect' && source.shape !== 'ellipse' && source.shape !== 'line') {
        throw new CanvasToolError('invalid_arguments', `未知形状：${String(source.shape)}`)
      }
      props.shape = source.shape
    }
    const fill = optionalString(source.fill) ?? optionalString(source.color)
    if (fill) props.fill = fill.slice(0, 1024)
    if (source.stroke !== undefined) {
      props.stroke = optionalString(source.stroke)?.slice(0, 1024)
    }
    if (source.strokeWidth !== undefined) {
      props.strokeWidth = clamp(numberOr(source.strokeWidth, 0), 0, 200)
    }
    if (source.radius !== undefined) {
      props.radius = clamp(numberOr(source.radius, 0), 0, 2000)
    }
  } else if (layer.type === 'image') {
    if (source.assetId !== undefined) {
      const assetId = requiredString(source, 'assetId')
      requireAsset(doc, assetId)
      props.assetId = assetId
    }
  }
  if (Object.keys(props).length > 0) {
    next = updateLayerProps(next, layerId, props)
  }
  return next
}

const ADJUSTMENT_KEYS = [
  'brightness',
  'contrast',
  'saturation',
  'hue',
  'temperature',
  'exposure',
  'blur'
] as const

function adjustmentsFrom(value: unknown): Partial<CanvasAdjustments> | undefined {
  if (!value || typeof value !== 'object') return undefined
  const raw = value as Record<string, unknown>
  const result: Partial<CanvasAdjustments> = {}
  for (const key of ADJUSTMENT_KEYS) {
    const number = optionalNumber(raw[key])
    if (number !== undefined) result[key] = number
  }
  return Object.keys(result).length > 0 ? result : undefined
}

function rectFrom(value: unknown) {
  const raw = record(value)
  return {
    x: numberOr(raw.x, 0),
    y: numberOr(raw.y, 0),
    width: Math.max(0, numberOr(raw.width, 0)),
    height: Math.max(0, numberOr(raw.height, 0))
  }
}

/** 解析并执行一个画布工具。 */
export async function executeCanvasTool(
  name: string,
  rawArguments: string,
  ctx: CanvasToolContext
): Promise<ToolExecution> {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawArguments || '{}')
  } catch {
    throw new CanvasToolError('invalid_arguments', '工具参数不是合法 JSON')
  }
  const args = record(parsed)
  const idFactory = ctx.idFactory ?? newId
  let doc = ctx.doc
  let affected: string[] = []
  let mutated = true
  const data: Record<string, unknown> = {}

  switch (name) {
    case 'canvas_state': {
      data.summary = summarizeAsText(doc)
      const audit = auditCanvasLayout(doc)
      data.layoutIssues = audit.overlaps
      data.offCanvas = audit.offCanvas
      data.overlapCount = audit.overlapCount
      data.offCanvasCount = audit.offCanvasCount
      data.layoutIssueCount = audit.overlapCount + audit.offCanvasCount
      data.layerCount = Object.keys(doc.layers).length
      data.selection = {
        ...doc.selection,
        ...(doc.selection.layerIds
          ? { layerIds: doc.selection.layerIds.slice(0, 20) }
          : {})
      }
      data.selectedCount =
        doc.selection.layerIds?.length ?? (doc.selection.layerId ? 1 : 0)
      return { doc, affected, mutated: false, data }
    }
    case 'canvas_describe_asset': {
      const a = assertKnownKeys(args, DESCRIBE_KEYS, 'canvas_describe_asset')
      const assetId = requiredString(a, 'assetId')
      if (!ctx.describeAsset) {
        throw new CanvasToolError(
          'vision_unavailable',
          '未配置视觉模型，无法识别图片'
        )
      }
      const result = await ctx.describeAsset({
        assetId,
        ...(optionalString(a.instruction)
          ? { instruction: optionalString(a.instruction)! }
          : {})
      })
      data.assetId = assetId
      data.description = result.text
      return { doc, affected, mutated: false, data }
    }
    case 'canvas_compose': {
      const a = assertKnownKeys(args, COMPOSE_KEYS, 'canvas_compose')
      const layersRaw = a.layers ?? a.sections
      if (!Array.isArray(layersRaw) || layersRaw.length === 0) {
        throw new CanvasToolError('invalid_arguments', 'layers 必须是非空数组')
      }
      if (layersRaw.length > 40) {
        throw new CanvasToolError(
          'invalid_arguments',
          `单次最多 40 层，收到 ${layersRaw.length} 层；请按区块分批构建`
        )
      }
      const replace =
        a.replace === undefined || a.replace === null
          ? Object.keys(doc.layers).length === 0
          : booleanOr(a.replace, false)
      let next = doc
      if (a.canvas !== undefined && a.canvas !== null) {
        const canvasRaw = record(a.canvas)
        const width = optionalNumber(canvasRaw.width)
        const height = optionalNumber(canvasRaw.height)
        next = {
          ...next,
          meta: {
            ...next.meta,
            ...(width !== undefined
              ? { width: Math.round(clamp(width, 64, 16384)) }
              : {}),
            ...(height !== undefined
              ? { height: Math.round(clamp(height, 64, 16384)) }
              : {}),
            ...(optionalString(canvasRaw.background)
              ? { background: optionalString(canvasRaw.background)! }
              : {})
          }
        }
      }
      if (replace) {
        next = {
          ...next,
          rootOrder: [],
          children: {},
          layers: {},
          selection: { layerId: null, feather: next.selection.feather }
        }
      }
      const added: string[] = []
      for (let index = 0; index < layersRaw.length; index += 1) {
        const layer = buildComposeLayer(
          record(layersRaw[index]),
          next,
          idFactory,
          index
        )
        next = addLayer(next, layer)
        added.push(layer.id)
      }
      doc = next
      affected = added
      data.added = added
      data.layerCount = added.length
      data.width = doc.meta.width
      data.height = doc.meta.height
      data.replaced = replace
      break
    }
    case 'canvas_add_layer': {
      const a = assertKnownKeys(args, ADD_LAYER_KEYS, 'canvas_add_layer')
      const type = requiredString(a, 'type')
      const transform = requiredTransform(a)
      const init = {
        name: optionalString(a.name)?.slice(0, 200),
        parentId: typeof a.parentId === 'string' ? a.parentId : null,
        transform,
        opacity: optionalNumber(a.opacity),
        blendMode: blendModeOf(a.blendMode),
        clippingMask:
          a.clippingMask === undefined ? undefined : booleanOr(a.clippingMask, false),
        visible: a.visible === undefined ? undefined : booleanOr(a.visible, true),
        locked: a.locked === undefined ? undefined : booleanOr(a.locked, false),
        shadow: shadowInit(a.shadow),
        adjustments: adjustmentsFrom(a.adjustments)
      }
      const id = idFactory('layer')
      let layer
      if (type === 'group') {
        layer = createGroupLayer(id, init)
      } else if (type === 'image') {
        const assetId = requiredString(a, 'assetId')
        requireAsset(doc, assetId)
        layer = createImageLayer(id, assetId, init)
      } else if (type === 'text') {
        layer = createTextLayer(id, requireText(a.text).slice(0, 5000), {
          ...init,
          fontFamily: optionalString(a.fontFamily)?.slice(0, 200),
          fontSize:
            optionalNumber(a.fontSize) === undefined
              ? undefined
              : Math.round(clamp(optionalNumber(a.fontSize)!, 1, 1000)),
          fontWeight:
            optionalNumber(a.fontWeight) === undefined
              ? undefined
              : Math.round(clamp(optionalNumber(a.fontWeight)!, 100, 900)),
          color: optionalString(a.color)?.slice(0, 256),
          align: alignOf(a.align),
          lineHeight:
            optionalNumber(a.lineHeight) === undefined
              ? undefined
              : clamp(optionalNumber(a.lineHeight)!, 0.5, 4),
          letterSpacing:
            optionalNumber(a.letterSpacing) === undefined
              ? undefined
              : clamp(optionalNumber(a.letterSpacing)!, -20, 100)
        })
      } else if (type === 'shape') {
        layer = createShapeLayer(
          id,
          a.shape === 'ellipse' || a.shape === 'line' ? a.shape : 'rect',
          {
            ...init,
            fill: optionalString(a.fill)?.slice(0, 1024),
            stroke: optionalString(a.stroke)?.slice(0, 1024),
            strokeWidth:
              optionalNumber(a.strokeWidth) === undefined
                ? undefined
                : clamp(optionalNumber(a.strokeWidth)!, 0, 200),
            radius:
              optionalNumber(a.radius) === undefined
                ? undefined
                : clamp(optionalNumber(a.radius)!, 0, 2000)
          }
        )
      } else {
        throw new CanvasToolError('invalid_arguments', `未知图层类型：${type}`)
      }
      doc = addLayer(doc, layer, {
        parentId: init.parentId,
        index: optionalNumber(a.index)
      })
      affected = [id]
      data.layerId = id
      break
    }
    case 'canvas_update_layer': {
      const a = assertKnownKeys(args, UPDATE_LAYER_KEYS, 'canvas_update_layer')
      const layerId = requiredString(a, 'layerId')
      doc = applyLayerPatch(doc, layerId, a)
      affected = [layerId]
      break
    }
    case 'canvas_align': {
      const a = assertKnownKeys(args, ALIGN_KEYS, 'canvas_align')
      const ids = layerIdsFrom(doc, a.layerIds)
      const modes = ['left', 'hcenter', 'right', 'top', 'vcenter', 'bottom'] as const
      const mode = modes.find((item) => item === a.mode)
      if (!mode) {
        throw new CanvasToolError('invalid_arguments', `未知对齐方式：${String(a.mode)}`)
      }
      const relativeTo = a.relativeTo === 'canvas' ? 'canvas' : 'selection'
      const before = doc
      doc = alignLayers(doc, ids, mode, relativeTo)
      affected = rootSelectedIds(before, ids)
      data.affected = affected
      data.count = affected.length
      break
    }
    case 'canvas_distribute': {
      const a = assertKnownKeys(args, DISTRIBUTE_KEYS, 'canvas_distribute')
      const ids = layerIdsFrom(doc, a.layerIds)
      const axis = a.axis === 'vertical' ? 'vertical' : 'horizontal'
      doc = distributeLayers(doc, ids, axis)
      affected = rootSelectedIds(doc, ids)
      data.affected = affected
      data.count = affected.length
      break
    }
    case 'canvas_batch_update': {
      const a = assertKnownKeys(args, BATCH_KEYS, 'canvas_batch_update')
      if (a.patch === undefined || a.patch === null) {
        throw new CanvasToolError('invalid_arguments', '缺少 patch')
      }
      const patch = assertKnownKeys(
        record(a.patch),
        UPDATE_LAYER_KEYS.filter((key) => key !== 'layerId'),
        'canvas_batch_update.patch'
      )
      let targets: string[]
      if (a.layerIds !== undefined && a.layerIds !== null) {
        targets = layerIdsFrom(doc, a.layerIds)
      } else if (a.where !== undefined && a.where !== null) {
        const where = assertKnownKeys(
          record(a.where),
          ['type', 'nameContains'],
          'canvas_batch_update.where'
        )
        const type = typeof where.type === 'string' ? where.type : undefined
        const nameContains = optionalString(where.nameContains)?.toLowerCase()
        targets = Object.values(doc.layers)
          .filter((layer) => !type || layer.type === type)
          .filter(
            (layer) =>
              !nameContains || layer.name.toLowerCase().includes(nameContains)
          )
          .map((layer) => layer.id)
      } else {
        throw new CanvasToolError(
          'invalid_arguments',
          '必须提供 layerIds 或 where 选择目标图层'
        )
      }
      if (targets.length === 0) {
        throw new CanvasToolError('no_matching_layers', '没有匹配的图层')
      }
      if (targets.length > 500) {
        throw new CanvasToolError('invalid_arguments', '单次最多批量修改 500 个图层')
      }
      let next = doc
      for (const id of targets) next = applyLayerPatch(next, id, patch)
      doc = next
      affected = targets
      data.affected = targets
      data.count = targets.length
      break
    }
    case 'canvas_duplicate': {
      const a = assertKnownKeys(args, DUPLICATE_KEYS, 'canvas_duplicate')
      const ids = layerIdsFrom(doc, a.layerIds)
      const result = duplicateLayers(doc, ids, {
        idFactory,
        offsetX: optionalNumber(a.offsetX),
        offsetY: optionalNumber(a.offsetY),
        count: optionalNumber(a.count)
      })
      doc = result.doc
      affected = result.affected
      data.affected = result.affected
      data.created = result.created
      data.count = result.affected.length
      break
    }
    case 'canvas_group': {
      const a = assertKnownKeys(args, GROUP_KEYS, 'canvas_group')
      const ids = layerIdsFrom(doc, a.layerIds)
      const result = groupLayers(doc, ids, {
        idFactory,
        name: optionalString(a.name)
      })
      doc = result.doc
      affected = [result.groupId]
      data.groupId = result.groupId
      data.count = ids.length
      break
    }
    case 'canvas_ungroup': {
      const a = assertKnownKeys(args, UNGROUP_KEYS, 'canvas_ungroup')
      const groupId = requiredString(a, 'groupId')
      const result = ungroupLayer(doc, groupId)
      doc = result.doc
      affected = result.affected
      data.affected = result.affected
      data.count = result.affected.length
      break
    }
    case 'canvas_resize': {
      const a = assertKnownKeys(args, RESIZE_KEYS, 'canvas_resize')
      const width = requiredFinite(a, 'width')
      const height = requiredFinite(a, 'height')
      doc = resizeCanvas(doc, {
        width,
        height,
        background: optionalString(a.background)
      })
      data.width = doc.meta.width
      data.height = doc.meta.height
      break
    }
    case 'canvas_reorder_layer': {
      const a = assertKnownKeys(args, REORDER_KEYS, 'canvas_reorder_layer')
      const layerId = requiredString(a, 'layerId')
      requireLayer(doc, layerId)
      doc = moveLayer(doc, layerId, {
        parentId:
          a.parentId === null
            ? null
            : typeof a.parentId === 'string'
              ? a.parentId
              : undefined,
        index: optionalNumber(a.index)
      })
      affected = [layerId]
      break
    }
    case 'canvas_delete_layer': {
      const a = assertKnownKeys(args, DELETE_KEYS, 'canvas_delete_layer')
      const layerId = requiredString(a, 'layerId')
      requireLayer(doc, layerId)
      doc = removeLayer(doc, layerId)
      affected = [layerId]
      break
    }
    case 'canvas_adjust_layer': {
      const a = assertKnownKeys(args, ADJUST_KEYS, 'canvas_adjust_layer')
      const layerId = requiredString(a, 'layerId')
      requireLayer(doc, layerId)
      const adjustments =
        a.adjustments !== undefined && a.adjustments !== null
          ? record(a.adjustments)
          : {}
      doc = adjustLayer(
        doc,
        layerId,
        {
          brightness: optionalNumber(adjustments.brightness),
          contrast: optionalNumber(adjustments.contrast),
          saturation: optionalNumber(adjustments.saturation),
          hue: optionalNumber(adjustments.hue),
          temperature: optionalNumber(adjustments.temperature),
          exposure: optionalNumber(adjustments.exposure),
          blur: optionalNumber(adjustments.blur)
        },
        booleanOr(a.reset, false)
      )
      affected = [layerId]
      break
    }
    case 'canvas_apply_mask': {
      const a = assertKnownKeys(args, MASK_KEYS, 'canvas_apply_mask')
      const layerId = requiredString(a, 'layerId')
      requireLayer(doc, layerId)
      if (booleanOr(a.remove, false)) {
        doc = applyMask(doc, layerId, null)
      } else {
        const mask =
          a.mask !== undefined && a.mask !== null ? record(a.mask) : {}
        doc = applyMask(doc, layerId, {
          kind:
            mask.kind === 'radial' || mask.kind === 'polygon' || mask.kind === 'asset'
              ? mask.kind
              : 'linear',
          angle: optionalNumber(mask.angle),
          start: optionalNumber(mask.start),
          end: optionalNumber(mask.end),
          invert: a.invert !== undefined ? booleanOr(a.invert, false) : undefined,
          feather: optionalNumber(mask.feather),
          enabled:
            mask.enabled === undefined ? undefined : booleanOr(mask.enabled, true),
          points: Array.isArray(mask.points)
            ? mask.points
                .map((point) => record(point))
                .map((point) => ({
                  x: numberOr(point.x, 0),
                  y: numberOr(point.y, 0)
                }))
            : undefined
        })
      }
      affected = [layerId]
      break
    }
    case 'canvas_set_selection': {
      const a = assertKnownKeys(args, SELECTION_KEYS, 'canvas_set_selection')
      doc = setSelection(doc, {
        ...(Array.isArray(a.layerIds)
          ? { layerIds: layerIdsFrom(doc, a.layerIds) }
          : a.layerId === null
            ? { layerId: null }
            : typeof a.layerId === 'string'
              ? { layerId: a.layerId }
              : {}),
        ...(a.rect ? { rect: rectFrom(a.rect) } : {}),
        ...(Array.isArray(a.polygon)
          ? {
              polygon: a.polygon
                .map((point) => record(point))
                .map((point) => ({ x: numberOr(point.x, 0), y: numberOr(point.y, 0) }))
            }
          : {}),
        ...(a.feather !== undefined ? { feather: numberOr(a.feather, 0) } : {})
      })
      data.selection = doc.selection
      // 选区只在本次运行内可见：不保存、不广播、不触发自检。
      return { doc, affected, mutated: false, data }
    }
    case 'canvas_inpaint_selection': {
      const a = assertKnownKeys(args, INPAINT_KEYS, 'canvas_inpaint_selection')
      if (!ctx.inpaint) {
        throw new CanvasToolError(
          'inpaint_unavailable',
          '未配置图像模型，无法执行局部重绘'
        )
      }
      if (!selectionBounds(doc.selection)) {
        throw new CanvasToolError('no_selection', '请先设置选区再局部重绘')
      }
      const prompt = requiredString(a, 'prompt')
      const outcome = await ctx.inpaint({
        prompt,
        layerId: typeof a.layerId === 'string' ? a.layerId : undefined,
        feather: optionalNumber(a.feather)
      })
      const layerId = idFactory('inpaint')
      doc = addAsset(doc, outcome.asset)
      doc = addLayer(
        doc,
        createImageLayer(layerId, outcome.asset.id, {
          name: '局部重绘',
          transform: {
            x: outcome.bounds.x,
            y: outcome.bounds.y,
            width: outcome.bounds.width,
            height: outcome.bounds.height
          }
        })
      )
      affected = [layerId]
      data.layerId = layerId
      data.assetId = outcome.asset.id
      break
    }
    default:
      throw new CanvasToolError('unknown_tool', `不支持的工具：${name}`)
  }

  if (mutated) {
    // 所有写工具统一在成功前校验，避免“工具成功、保存失败”。
    try {
      parseCanvasDocument(doc)
    } catch (error) {
      throw new CanvasToolError(
        'invalid_document',
        `画布未通过校验：${(error as Error).message.slice(0, 300)}`
      )
    }
  }

  return { doc, affected, mutated, data }
}

/** 由 compose 的单层 spec 构建图层；错误信息带上层下标。 */
function buildComposeLayer(
  spec: Record<string, unknown>,
  doc: CanvasDocument,
  idFactory: (prefix?: string) => string,
  index: number
) {
  try {
    const a = assertKnownKeys(spec, LAYER_SPEC_KEYS, `layers[${index}]`)
    const type = requiredString(a, 'type')
    const transform = requiredTransform({
      transform: {
        x: a.x,
        y: a.y,
        width: a.width,
        height: a.height,
        rotation: a.rotation,
        scaleX: a.scaleX,
        scaleY: a.scaleY
      }
    })
    const init = {
      name: (optionalString(a.name) ?? optionalString(a.role))?.slice(0, 200),
      transform,
      opacity: optionalNumber(a.opacity),
      blendMode: blendModeOf(a.blendMode),
      clippingMask:
        a.clippingMask === undefined ? undefined : booleanOr(a.clippingMask, false),
      visible: a.visible === undefined ? undefined : booleanOr(a.visible, true),
      locked: a.locked === undefined ? undefined : booleanOr(a.locked, false),
      shadow: shadowInit(a.shadow)
    }
    const id = idFactory(type === 'shape' ? 'shape' : type === 'text' ? 'text' : 'layer')
    if (type === 'shape') {
      return createShapeLayer(
        id,
        a.shape === 'ellipse' || a.shape === 'line' ? a.shape : 'rect',
        {
          ...init,
          fill: optionalString(a.fill)?.slice(0, 1024),
          stroke: optionalString(a.stroke)?.slice(0, 1024),
          strokeWidth:
            optionalNumber(a.strokeWidth) === undefined
              ? undefined
              : clamp(optionalNumber(a.strokeWidth)!, 0, 200),
          radius:
            optionalNumber(a.radius) === undefined
              ? undefined
              : clamp(optionalNumber(a.radius)!, 0, 2000)
        }
      )
    }
    if (type === 'text') {
      return createTextLayer(id, requireText(a.text ?? a.copy).slice(0, 5000), {
        ...init,
        fontFamily: optionalString(a.fontFamily)?.slice(0, 200),
        fontSize:
          optionalNumber(a.fontSize) === undefined
            ? undefined
            : Math.round(clamp(optionalNumber(a.fontSize)!, 1, 1000)),
        fontWeight:
          optionalNumber(a.fontWeight) === undefined
            ? undefined
            : Math.round(clamp(optionalNumber(a.fontWeight)!, 100, 900)),
        color: optionalString(a.color)?.slice(0, 256),
        align: alignOf(a.align),
        lineHeight:
          optionalNumber(a.lineHeight) === undefined
            ? undefined
            : clamp(optionalNumber(a.lineHeight)!, 0.5, 4),
        letterSpacing:
          optionalNumber(a.letterSpacing) === undefined
            ? undefined
            : clamp(optionalNumber(a.letterSpacing)!, -20, 100)
      })
    }
    if (type === 'image') {
      const assetId = requiredString(a, 'assetId')
      requireAsset(doc, assetId)
      return createImageLayer(id, assetId, init)
    }
    if (type === 'group') {
      return createGroupLayer(id, init)
    }
    throw new CanvasToolError(
      'invalid_arguments',
      `type 必须是 shape/text/image/group，收到 ${type}`
    )
  } catch (error) {
    if (error instanceof CanvasToolError) {
      throw new CanvasToolError(error.code, `layers[${index}]：${error.message}`)
    }
    throw error
  }
}

/** 工具结果的标题摘要（供界面展示）。 */
export function summarizeToolCall(name: string, data: Record<string, unknown>): string {
  if (name === 'generate_image') return '生成图片'
  if (name === 'canvas_state') {
    const layerCount = Number(data.layerCount ?? 0)
    const overlapCount = Number(data.overlapCount ?? 0)
    const offCanvasCount = Number(data.offCanvasCount ?? 0)
    const details = [`${layerCount} 层`]
    if (overlapCount > 0) details.push(`${overlapCount} 处重叠`)
    if (offCanvasCount > 0) details.push(`${offCanvasCount} 个越界`)
    return `读取画布状态（${details.join('，')}）`
  }
  if (name === 'canvas_describe_asset') return '识别画布图片'
  if (name === 'canvas_compose') {
    return `生成 ${String(data.layerCount ?? 0)} 个图层`
  }
  if (name === 'canvas_align') return '对齐图层'
  if (name === 'canvas_distribute') return '等距分布'
  if (name === 'canvas_batch_update') {
    return `批量修改 ${String(data.count ?? 0)} 个图层`
  }
  if (name === 'canvas_duplicate') {
    return `复制 ${String(data.count ?? 0)} 个图层`
  }
  if (name === 'canvas_group') return '组合图层'
  if (name === 'canvas_ungroup') return '取消组合'
  if (name === 'canvas_resize') {
    return `画布 ${String(data.width ?? '')}×${String(data.height ?? '')}`
  }
  if (name === 'canvas_add_layer') return `新增图层 ${String(data.layerId ?? '')}`
  if (name === 'canvas_delete_layer') return '删除图层'
  if (name === 'canvas_adjust_layer') return '调整图层调色'
  if (name === 'canvas_apply_mask') return '更新图层蒙版'
  if (name === 'canvas_set_selection') return '更新选区'
  if (name === 'canvas_inpaint_selection') return '局部重绘'
  if (name === 'canvas_update_layer') return '更新图层'
  if (name === 'canvas_reorder_layer') return '调整图层顺序'
  return name
}

/** 供摘要展示的掩码类型（保留导出，避免未使用告警）。 */
export type CanvasMaskValue = CanvasMask
