/**
 * 画布左侧图层树与右侧属性面板。
 */
import { useEffect, useMemo, useState, type JSX } from 'react'
import type {
  CanvasAdjustments,
  CanvasLayer,
  CanvasMask
} from '@shared/domain/canvas'
import { BLEND_MODES } from '@shared/domain/canvas'
import {
  hasAdjustments,
  selectedLayerIds
} from '@shared/lib/canvas-ops'
import type { AlignMode } from '@shared/lib/canvas-ops'
import { useWorkspaceStore } from '../../store/workspace.store'
import { Icon } from '../../components/ui/Icon'
import { cn } from '../../lib/format'

const ADJUSTMENT_ROWS: { key: keyof CanvasAdjustments; label: string; min: number; max: number }[] = [
  { key: 'brightness', label: '亮度', min: -100, max: 100 },
  { key: 'contrast', label: '对比度', min: -100, max: 100 },
  { key: 'saturation', label: '饱和度', min: -100, max: 100 },
  { key: 'hue', label: '色相', min: -180, max: 180 },
  { key: 'temperature', label: '色温', min: -100, max: 100 },
  { key: 'exposure', label: '曝光', min: -100, max: 100 },
  { key: 'blur', label: '模糊', min: 0, max: 50 }
]

const ALIGN_BUTTONS: { mode: AlignMode; label: string; title: string }[] = [
  { mode: 'left', label: '⇤', title: '左对齐' },
  { mode: 'hcenter', label: '↔', title: '水平居中' },
  { mode: 'right', label: '⇥', title: '右对齐' },
  { mode: 'top', label: '⤒', title: '顶部对齐' },
  { mode: 'vcenter', label: '↕', title: '垂直居中' },
  { mode: 'bottom', label: '⤓', title: '底部对齐' }
]

/** 图层树。 */
export function LayerPanel(): JSX.Element {
  const doc = useWorkspaceStore((state) => state.doc)
  const pending = useWorkspaceStore((state) => state.pending)
  const setLayerSelection = useWorkspaceStore((state) => state.setLayerSelection)
  const toggleLayerSelection = useWorkspaceStore((state) => state.toggleLayerSelection)
  const updateLayerPatch = useWorkspaceStore((state) => state.updateLayerPatch)
  const deleteSelected = useWorkspaceStore((state) => state.deleteSelected)
  const groupSelection = useWorkspaceStore((state) => state.groupSelection)
  const ungroupSelection = useWorkspaceStore((state) => state.ungroupSelection)
  const addShape = useWorkspaceStore((state) => state.addShape)
  const addText = useWorkspaceStore((state) => state.addText)
  const addImage = useWorkspaceStore((state) => state.addImage)
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  const [editingId, setEditingId] = useState<string | null>(null)

  if (!doc) return <div />
  const selected = new Set(selectedLayerIds(doc))
  const selectedCount = selected.size

  const renderRows = (ids: string[], depth: number): JSX.Element[] =>
    [...ids].reverse().flatMap((id) => {
      const layer = doc.layers[id]
      if (!layer) return []
      const isSelected = selected.has(id)
      const children = doc.children[id] ?? []
      const isCollapsed = collapsed.has(id)
      const row = (
        <div
          key={id}
          onClick={(event) => {
            if (event.shiftKey || event.metaKey || event.ctrlKey) toggleLayerSelection(id)
            else setLayerSelection([id])
          }}
          className={cn(
            'group flex cursor-pointer items-center gap-1 rounded px-1.5 py-1 text-[11px]',
            isSelected
              ? 'bg-primary/15 text-text-primary'
              : 'text-text-secondary hover:bg-surface-2/60'
          )}
          style={{ paddingLeft: 6 + depth * 12 }}
        >
          {layer.type === 'group' ? (
            <button
              type="button"
              onClick={(event) => {
                event.stopPropagation()
                setCollapsed((current) => {
                  const next = new Set(current)
                  if (next.has(id)) next.delete(id)
                  else next.add(id)
                  return next
                })
              }}
              className="text-text-muted"
            >
              <Icon
                name="chevron-down"
                className={cn('size-3 transition-transform', isCollapsed && '-rotate-90')}
              />
            </button>
          ) : (
            <Icon
              name={
                layer.type === 'text'
                  ? 'file'
                  : layer.type === 'image'
                    ? 'image'
                    : 'layers'
              }
              className="size-3 shrink-0 text-text-muted"
            />
          )}
          {editingId === id ? (
            <input
              autoFocus
              defaultValue={layer.name}
              maxLength={200}
              onClick={(event) => event.stopPropagation()}
              onBlur={(event) => {
                const name = event.target.value.trim()
                if (name) updateLayerPatch(id, { name })
                setEditingId(null)
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter') event.currentTarget.blur()
                if (event.key === 'Escape') setEditingId(null)
              }}
              className="min-w-0 flex-1 rounded border border-primary/40 bg-field px-1 py-0.5 text-[11px] text-text-primary focus:outline-none"
            />
          ) : (
            <span
              className="min-w-0 flex-1 truncate"
              title="双击重命名"
              onDoubleClick={(event) => {
                event.stopPropagation()
                setEditingId(id)
              }}
            >
              {layer.name}
            </span>
          )}
          {layer.mask ? <span className="text-[8px] text-cyan">M</span> : null}
          {layer.clippingMask ? <span className="text-[8px] text-accent">C</span> : null}
          <button
            type="button"
            title={layer.visible ? '隐藏' : '显示'}
            onClick={(event) => {
              event.stopPropagation()
              updateLayerPatch(id, { visible: !layer.visible })
            }}
            className="text-text-muted opacity-0 group-hover:opacity-100"
          >
            <Icon name={layer.visible ? 'eye' : 'eye-off'} className="size-3" />
          </button>
          <button
            type="button"
            title={layer.locked ? '解锁' : '锁定'}
            onClick={(event) => {
              event.stopPropagation()
              updateLayerPatch(id, { locked: !layer.locked })
            }}
            className={cn(
              'text-text-muted',
              layer.locked ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
            )}
          >
            <Icon name={layer.locked ? 'lock' : 'unlock'} className="size-3" />
          </button>
        </div>
      )
      const nested =
        layer.type === 'group' && !isCollapsed ? renderRows(children, depth + 1) : []
      return [row, ...nested]
    })

  return (
    <div
      className={cn(
        'flex h-full min-h-0 flex-col',
        pending && 'pointer-events-none opacity-70'
      )}
    >
      <div className="flex h-8 shrink-0 items-center gap-0.5 border-b border-border px-1">
        <div className="flex items-center gap-0.5">
          <button
            type="button"
            title="矩形"
            aria-label="添加矩形"
            disabled={pending}
            onClick={() => addShape('rect')}
            className="flex size-5 items-center justify-center rounded text-text-muted hover:bg-surface-2 disabled:opacity-40"
          >
            <Icon name="square" className="size-3.5" />
          </button>
          <button
            type="button"
            title="椭圆"
            aria-label="添加椭圆"
            disabled={pending}
            onClick={() => addShape('ellipse')}
            className="flex size-5 items-center justify-center rounded text-text-muted hover:bg-surface-2 disabled:opacity-40"
          >
            <Icon name="circle" className="size-3.5" />
          </button>
          <button
            type="button"
            title="文本"
            aria-label="添加文本"
            disabled={pending}
            onClick={addText}
            className="flex size-5 items-center justify-center rounded text-text-muted hover:bg-surface-2 disabled:opacity-40"
          >
            <Icon name="type" className="size-3.5" />
          </button>
          <button
            type="button"
            title="图片"
            aria-label="添加图片"
            disabled={pending}
            onClick={() => void addImage()}
            className="flex size-5 items-center justify-center rounded text-text-muted hover:bg-surface-2 disabled:opacity-40"
          >
            <Icon name="image" className="size-3.5" />
          </button>
          <button
            type="button"
            title="组合（⌘/Ctrl+G）"
            aria-label="组合"
            disabled={pending || selectedCount < 2}
            onClick={groupSelection}
            className="flex size-5 items-center justify-center rounded text-text-muted hover:bg-surface-2 disabled:opacity-40"
          >
            <Icon name="layers" className="size-3.5" />
          </button>
          <button
            type="button"
            title="取消组合（⇧⌘/Ctrl+G）"
            aria-label="取消组合"
            disabled={
              pending ||
              !selectedLayerIds(doc).some((id) => doc.layers[id]?.type === 'group')
            }
            onClick={ungroupSelection}
            className="flex size-5 items-center justify-center rounded text-text-muted hover:bg-surface-2 disabled:opacity-40"
          >
            <Icon name="unlock" className="size-3.5" />
          </button>
          <button
            type="button"
            title="删除选中图层"
            aria-label="删除选中图层"
            disabled={pending || selectedCount === 0}
            onClick={deleteSelected}
            className="flex size-5 items-center justify-center rounded text-danger/80 hover:bg-danger/10 disabled:opacity-40"
          >
            <Icon name="trash" className="size-3.5" />
          </button>
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto py-1">
        {renderRows(doc.rootOrder, 0)}
        {doc.rootOrder.length === 0 ? (
          <p className="px-3 py-4 text-[11px] text-text-muted">
            画布还是空的，添加图层或让 AI 生成构图。
          </p>
        ) : null}
      </div>
    </div>
  )
}

function NumberField({
  label,
  value,
  onChange,
  step = 1
}: {
  label: string
  value: number
  onChange: (value: number) => void
  step?: number
}): JSX.Element {
  return (
    <label className="flex items-center gap-1 text-[10px] text-text-muted">
      <span className="w-8 shrink-0">{label}</span>
      <input
        type="number"
        value={Number.isFinite(value) ? Math.round(value * 100) / 100 : 0}
        step={step}
        onChange={(event) => {
          const next = Number(event.target.value)
          if (Number.isFinite(next)) onChange(next)
        }}
        className="w-full rounded border border-border bg-field px-1.5 py-1 text-[10px] text-text-primary focus:border-primary focus:outline-none"
      />
    </label>
  )
}

/** 失焦/回车才提交的数值输入；用于画布尺寸，避免每敲一位就重新适应视口。 */
function CommitNumberField({
  label,
  value,
  onCommit,
  min,
  max
}: {
  label: string
  value: number
  onCommit: (value: number) => void
  min: number
  max: number
}): JSX.Element {
  const [draft, setDraft] = useState(String(value))
  useEffect(() => setDraft(String(value)), [value])
  const commit = (): void => {
    const parsed = Number(draft)
    if (!Number.isFinite(parsed)) {
      setDraft(String(value))
      return
    }
    const next = Math.min(max, Math.max(min, Math.round(parsed)))
    setDraft(String(next))
    if (next !== value) onCommit(next)
  }
  return (
    <label className="flex items-center gap-1 text-[10px] text-text-muted">
      <span className="w-6 shrink-0">{label}</span>
      <input
        type="number"
        value={draft}
        min={min}
        max={max}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === 'Enter') event.currentTarget.blur()
        }}
        className="w-full rounded border border-border bg-field px-1.5 py-1 text-[10px] text-text-primary focus:border-primary focus:outline-none"
      />
    </label>
  )
}

function SliderRow({
  label,
  value,
  min,
  max,
  onChange
}: {
  label: string
  value: number
  min: number
  max: number
  onChange: (value: number) => void
}): JSX.Element {
  return (
    <label className="block text-[10px] text-text-muted">
      <span className="flex justify-between">
        <span>{label}</span>
        <span className="font-mono">{Math.round(value)}</span>
      </span>
      <input
        type="range"
        min={min}
        max={max}
        value={value}
        onChange={(event) => onChange(Number(event.target.value))}
        className="mt-0.5 w-full accent-primary"
      />
    </label>
  )
}

/** 属性面板。 */
export function InspectorPanel(): JSX.Element {
  const doc = useWorkspaceStore((state) => state.doc)
  const pending = useWorkspaceStore((state) => state.pending)
  const updateLayerPatch = useWorkspaceStore((state) => state.updateLayerPatch)
  const adjustLayerValues = useWorkspaceStore((state) => state.adjustLayerValues)
  const applyLayerMask = useWorkspaceStore((state) => state.applyLayerMask)
  const updateLayerOwnProps = useWorkspaceStore((state) => state.updateLayerOwnProps)
  const updateLayerShadow = useWorkspaceStore((state) => state.updateLayerShadow)
  const setSelectionFeather = useWorkspaceStore((state) => state.setSelectionFeather)
  const reorderLayer = useWorkspaceStore((state) => state.reorderLayer)
  const deleteSelected = useWorkspaceStore((state) => state.deleteSelected)
  const alignSelection = useWorkspaceStore((state) => state.alignSelection)
  const distributeSelection = useWorkspaceStore((state) => state.distributeSelection)
  const groupSelection = useWorkspaceStore((state) => state.groupSelection)
  const setSelectionOpacity = useWorkspaceStore((state) => state.setSelectionOpacity)
  const resizeCanvas = useWorkspaceStore((state) => state.resizeCanvas)
  const replaceImageAsset = useWorkspaceStore((state) => state.replaceImageAsset)
  const [alignAnchor, setAlignAnchor] = useState<'canvas' | 'selection'>('selection')

  const selectedIds = useMemo(
    () => (doc ? selectedLayerIds(doc) : []),
    [doc]
  )
  const layer = useMemo<CanvasLayer | null>(() => {
    const id = doc?.selection.layerId
    return id && doc ? (doc.layers[id] ?? null) : null
  }, [doc])

  if (!doc) return <div />

  if (selectedIds.length > 1) {
    return (
      <div className={cn('space-y-3 p-3', pending && 'pointer-events-none opacity-70')}>
        <div className="flex items-center justify-between">
          <h3 className="font-mono text-[10px] uppercase tracking-wider text-text-muted">
            已选 {selectedIds.length} 个图层
          </h3>
          <button
            type="button"
            onClick={() => setAlignAnchor((value) => (value === 'canvas' ? 'selection' : 'canvas'))}
            className="rounded border border-border px-1.5 py-0.5 text-[9px] text-text-muted hover:text-text-secondary"
          >
            基准:{alignAnchor === 'canvas' ? '画布' : '选区'}
          </button>
        </div>
        <div className="grid grid-cols-6 gap-1">
          {ALIGN_BUTTONS.map((item) => (
            <button
              key={item.mode}
              type="button"
              title={item.title}
              aria-label={item.title}
              disabled={pending}
              onClick={() => alignSelection(item.mode, alignAnchor)}
              className="rounded border border-border py-1 text-[11px] text-text-muted hover:bg-surface-2 hover:text-text-secondary disabled:opacity-40"
            >
              {item.label}
            </button>
          ))}
        </div>
        <div className="grid grid-cols-2 gap-1">
          <button
            type="button"
            disabled={pending || selectedIds.length < 3}
            onClick={() => distributeSelection('horizontal')}
            className="rounded border border-border py-1 text-[10px] text-text-muted hover:text-text-secondary disabled:opacity-40"
          >
            水平等距
          </button>
          <button
            type="button"
            disabled={pending || selectedIds.length < 3}
            onClick={() => distributeSelection('vertical')}
            className="rounded border border-border py-1 text-[10px] text-text-muted hover:text-text-secondary disabled:opacity-40"
          >
            垂直等距
          </button>
        </div>
        <div className="grid grid-cols-2 gap-1">
          <button
            type="button"
            disabled={pending}
            onClick={groupSelection}
            className="rounded bg-primary/15 py-1 text-[10px] text-primary disabled:opacity-40"
          >
            组合
          </button>
          <button
            type="button"
            disabled={pending}
            onClick={deleteSelected}
            className="rounded bg-danger/10 py-1 text-[10px] text-danger disabled:opacity-40"
          >
            删除
          </button>
        </div>
        <SliderRow
          label="统一透明度"
          value={Math.round((layer?.opacity ?? 1) * 100)}
          min={0}
          max={100}
          onChange={(value) => setSelectionOpacity(value / 100)}
        />
      </div>
    )
  }

  if (!layer) {
    return (
      <div className={cn('space-y-3 p-3', pending && 'pointer-events-none opacity-70')}>
        <h3 className="font-mono text-[10px] uppercase tracking-wider text-text-muted">画布</h3>
        <div className="grid grid-cols-2 gap-2">
          <CommitNumberField
            label="宽"
            value={doc.meta.width}
            min={64}
            max={16384}
            onCommit={(width) =>
              resizeCanvas({ width, height: doc.meta.height })
            }
          />
          <CommitNumberField
            label="高"
            value={doc.meta.height}
            min={64}
            max={16384}
            onCommit={(height) =>
              resizeCanvas({ width: doc.meta.width, height })
            }
          />
        </div>
        <label className="block text-[10px] text-text-muted">
          背景（CSS 颜色或渐变）
          <input
            defaultValue={doc.meta.background}
            maxLength={1024}
            onBlur={(event) => {
              const background = event.target.value.trim()
              if (background && background !== doc.meta.background) {
                resizeCanvas({
                  width: doc.meta.width,
                  height: doc.meta.height,
                  background
                })
              }
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') event.currentTarget.blur()
            }}
            className="mt-0.5 w-full rounded border border-border bg-field px-1.5 py-1 text-[10px] text-text-primary focus:border-primary focus:outline-none"
          />
        </label>
        <p className="text-[10px] text-text-muted">· {doc.meta.dpi}dpi · {doc.meta.colorSpace}</p>
        <SliderRow
          label="选区羽化"
          value={doc.selection.feather}
          min={0}
          max={100}
          onChange={setSelectionFeather}
        />
        <p className="text-[10px] leading-relaxed text-text-muted">
          选择工具下拖动可框选图层；区域工具下拖动可建立局部重绘选区。Shift/Cmd 点击可多选。
        </p>
      </div>
    )
  }

  const disabled = pending || layer.locked
  const transform = layer.transform
  const shadow = layer.shadow

  return (
    <div className={cn('space-y-3 p-3', pending && 'pointer-events-none opacity-70')}>
      <div className="flex items-center justify-between gap-2">
        <h3 className="min-w-0 truncate font-mono text-[10px] uppercase tracking-wider text-text-muted">
          {layer.name}
        </h3>
        <div className="flex shrink-0 items-center gap-0.5">
          <span className="mr-1 font-mono text-[9px] text-text-muted">{layer.type}</span>
          <button
            type="button"
            title="上移一层"
            aria-label="上移一层"
            disabled={pending}
            onClick={() => reorderLayer(layer.id, 'up')}
            className="flex size-6 items-center justify-center rounded text-text-muted hover:bg-surface-2 disabled:opacity-40"
          >
            <Icon name="chevron-up" className="size-3.5" />
          </button>
          <button
            type="button"
            title="下移一层"
            aria-label="下移一层"
            disabled={pending}
            onClick={() => reorderLayer(layer.id, 'down')}
            className="flex size-6 items-center justify-center rounded text-text-muted hover:bg-surface-2 disabled:opacity-40"
          >
            <Icon name="chevron-down" className="size-3.5" />
          </button>
          <button
            type="button"
            title="删除图层"
            aria-label="删除图层"
            disabled={pending}
            onClick={deleteSelected}
            className="flex size-6 items-center justify-center rounded text-danger/80 hover:bg-danger/10 disabled:opacity-40"
          >
            <Icon name="trash" className="size-3.5" />
          </button>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-1.5">
        <NumberField
          label="X"
          value={transform.x}
          onChange={(x) => updateLayerPatch(layer.id, { transform: { x } })}
        />
        <NumberField
          label="Y"
          value={transform.y}
          onChange={(y) => updateLayerPatch(layer.id, { transform: { y } })}
        />
        <NumberField
          label="宽"
          value={transform.width}
          onChange={(width) => updateLayerPatch(layer.id, { transform: { width } })}
        />
        <NumberField
          label="高"
          value={transform.height}
          onChange={(height) => updateLayerPatch(layer.id, { transform: { height } })}
        />
        <NumberField
          label="旋转"
          value={transform.rotation}
          onChange={(rotation) => updateLayerPatch(layer.id, { transform: { rotation } })}
        />
        <NumberField
          label="透明"
          value={layer.opacity}
          step={0.05}
          onChange={(opacity) => updateLayerPatch(layer.id, { opacity })}
        />
      </div>

      <label className="block text-[10px] text-text-muted">
        混合模式
        <select
          value={layer.blendMode}
          onChange={(event) =>
            updateLayerPatch(layer.id, {
              blendMode: event.target.value as (typeof BLEND_MODES)[number]
            })
          }
          className="mt-0.5 w-full rounded border border-border bg-field px-1.5 py-1 text-[10px] text-text-primary focus:border-primary focus:outline-none"
        >
          {BLEND_MODES.map((mode) => (
            <option key={mode} value={mode} className="bg-field">
              {mode}
            </option>
          ))}
        </select>
      </label>

      <label className="flex items-center justify-between text-[10px] text-text-muted">
        剪贴蒙版（近似下方 bbox）
        <input
          type="checkbox"
          checked={layer.clippingMask}
          onChange={(event) => updateLayerPatch(layer.id, { clippingMask: event.target.checked })}
          className="accent-primary"
        />
      </label>

      {layer.type === 'text' ? (
        <div className="space-y-1.5 rounded border border-border bg-surface-0/50 p-2">
          <textarea
            value={layer.text}
            maxLength={5000}
            onChange={(event) => updateLayerOwnProps(layer.id, { text: event.target.value })}
            rows={3}
            className="w-full resize-y rounded border border-border bg-field px-1.5 py-1 text-[10px] text-text-primary focus:border-primary focus:outline-none"
          />
          <div className="grid grid-cols-2 gap-1.5">
            <NumberField
              label="字号"
              value={layer.fontSize}
              onChange={(fontSize) => updateLayerOwnProps(layer.id, { fontSize })}
            />
            <NumberField
              label="字重"
              value={layer.fontWeight}
              step={100}
              onChange={(fontWeight) => updateLayerOwnProps(layer.id, { fontWeight })}
            />
            <NumberField
              label="行高"
              value={layer.lineHeight}
              step={0.1}
              onChange={(lineHeight) => updateLayerOwnProps(layer.id, { lineHeight })}
            />
            <NumberField
              label="字距"
              value={layer.letterSpacing}
              step={0.5}
              onChange={(letterSpacing) => updateLayerOwnProps(layer.id, { letterSpacing })}
            />
          </div>
          <label className="block text-[10px] text-text-muted">
            字体
            <input
              value={layer.fontFamily}
              maxLength={200}
              onChange={(event) => updateLayerOwnProps(layer.id, { fontFamily: event.target.value })}
              className="mt-0.5 w-full rounded border border-border bg-field px-1.5 py-1 text-[10px] text-text-primary focus:border-primary focus:outline-none"
            />
          </label>
          <div className="flex items-center gap-1.5">
            <input
              type="color"
              value={layer.color.startsWith('#') ? layer.color.slice(0, 7) : '#ffffff'}
              onChange={(event) => updateLayerOwnProps(layer.id, { color: event.target.value })}
              className="h-6 w-8 rounded border border-border bg-field"
            />
            <input
              value={layer.color}
              maxLength={256}
              onChange={(event) => updateLayerOwnProps(layer.id, { color: event.target.value })}
              className="min-w-0 flex-1 rounded border border-border bg-field px-1.5 py-1 text-[10px] text-text-primary focus:border-primary focus:outline-none"
            />
            <select
              value={layer.align}
              onChange={(event) =>
                updateLayerOwnProps(layer.id, {
                  align: event.target.value as 'left' | 'center' | 'right'
                })
              }
              className="rounded border border-border bg-field px-1 py-1 text-[10px] text-text-primary"
            >
              <option value="left" className="bg-field">左对齐</option>
              <option value="center" className="bg-field">居中</option>
              <option value="right" className="bg-field">右对齐</option>
            </select>
          </div>
        </div>
      ) : null}

      {layer.type === 'shape' ? (
        <div className="space-y-1.5 rounded border border-border bg-surface-0/50 p-2">
          <div className="flex items-center gap-1.5">
            <input
              type="color"
              value={layer.fill.startsWith('#') ? layer.fill.slice(0, 7) : '#f97316'}
              onChange={(event) => updateLayerOwnProps(layer.id, { fill: event.target.value })}
              className="h-6 w-8 rounded border border-border bg-field"
            />
            <input
              value={layer.fill}
              maxLength={1024}
              onChange={(event) => updateLayerOwnProps(layer.id, { fill: event.target.value })}
              title="支持任意 CSS 值，例如 linear-gradient(...)"
              className="min-w-0 flex-1 rounded border border-border bg-field px-1.5 py-1 text-[10px] text-text-primary focus:border-primary focus:outline-none"
            />
          </div>
          <div className="grid grid-cols-2 gap-1.5">
            <NumberField
              label="圆角"
              value={layer.radius}
              onChange={(radius) => updateLayerOwnProps(layer.id, { radius })}
            />
            <NumberField
              label="描边宽"
              value={layer.strokeWidth}
              onChange={(strokeWidth) => updateLayerOwnProps(layer.id, { strokeWidth })}
            />
          </div>
          <div className="flex items-center gap-1.5">
            <input
              type="color"
              value={layer.stroke.startsWith('#') ? layer.stroke.slice(0, 7) : '#ffffff'}
              onChange={(event) => updateLayerOwnProps(layer.id, { stroke: event.target.value })}
              className="h-6 w-8 rounded border border-border bg-field"
            />
            <input
              value={layer.stroke}
              maxLength={1024}
              onChange={(event) => updateLayerOwnProps(layer.id, { stroke: event.target.value })}
              className="min-w-0 flex-1 rounded border border-border bg-field px-1.5 py-1 text-[10px] text-text-primary focus:border-primary focus:outline-none"
            />
          </div>
        </div>
      ) : null}

      {layer.type === 'image' ? (
        <div className="flex items-center gap-1.5 rounded border border-border bg-surface-0/50 p-2">
          <span className="min-w-0 flex-1 truncate font-mono text-[9px] text-text-muted">
            {layer.assetId}
          </span>
          <button
            type="button"
            disabled={disabled}
            onClick={() => void replaceImageAsset(layer.id)}
            className="rounded bg-primary/15 px-2 py-1 text-[10px] text-primary disabled:opacity-40"
          >
            替换图片
          </button>
        </div>
      ) : null}

      <div className="space-y-1.5 rounded border border-border bg-surface-0/50 p-2">
        <div className="flex items-center justify-between text-[10px] text-text-muted">
          <span>阴影</span>
          <input
            type="checkbox"
            checked={Boolean(shadow)}
            onChange={(event) =>
              updateLayerShadow(
                layer.id,
                event.target.checked
                  ? { x: 0, y: 4, blur: 12, spread: 0, color: '#00000080' }
                  : null
              )
            }
            className="accent-primary"
          />
        </div>
        {shadow ? (
          <>
            <div className="grid grid-cols-2 gap-1.5">
              <NumberField
                label="X"
                value={shadow.x}
                onChange={(x) => updateLayerShadow(layer.id, { ...shadow, x })}
              />
              <NumberField
                label="Y"
                value={shadow.y}
                onChange={(y) => updateLayerShadow(layer.id, { ...shadow, y })}
              />
              <NumberField
                label="模糊"
                value={shadow.blur}
                onChange={(blur) => updateLayerShadow(layer.id, { ...shadow, blur })}
              />
              {layer.type === 'text' ? null : (
                <NumberField
                  label="扩散"
                  value={shadow.spread}
                  onChange={(spread) => updateLayerShadow(layer.id, { ...shadow, spread })}
                />
              )}
            </div>
            <div className="flex items-center gap-1.5">
              <input
                type="color"
                value={shadow.color.startsWith('#') ? shadow.color.slice(0, 7) : '#000000'}
                onChange={(event) =>
                  updateLayerShadow(layer.id, { ...shadow, color: event.target.value })
                }
                className="h-6 w-8 rounded border border-border bg-field"
              />
              <input
                value={shadow.color}
                maxLength={256}
                onChange={(event) =>
                  updateLayerShadow(layer.id, { ...shadow, color: event.target.value })
                }
                className="min-w-0 flex-1 rounded border border-border bg-field px-1.5 py-1 text-[10px] text-text-primary focus:border-primary focus:outline-none"
              />
            </div>
          </>
        ) : null}
      </div>

      <div className="space-y-2 rounded border border-border bg-surface-0/50 p-2">
        <div className="flex items-center justify-between">
          <span className="text-[10px] text-text-muted">非破坏性调色</span>
          {hasAdjustments(layer.adjustments) ? (
            <button
              type="button"
              onClick={() => adjustLayerValues(layer.id, {}, true)}
              className="text-[9px] text-primary hover:underline"
            >
              重置
            </button>
          ) : null}
        </div>
        {ADJUSTMENT_ROWS.map((row) => (
          <SliderRow
            key={row.key}
            label={row.label}
            value={layer.adjustments[row.key]}
            min={row.min}
            max={row.max}
            onChange={(value) => adjustLayerValues(layer.id, { [row.key]: value })}
          />
        ))}
      </div>

      <div className="space-y-1.5 rounded border border-border bg-surface-0/50 p-2">
        <span className="text-[10px] text-text-muted">蒙版</span>
        <select
          value={layer.mask?.kind ?? 'linear'}
          onChange={(event) =>
            applyLayerMask(layer.id, {
              kind: event.target.value as CanvasMask['kind']
            })
          }
          className="w-full rounded border border-border bg-field px-1.5 py-1 text-[10px] text-text-primary"
        >
          <option value="linear" className="bg-field">线性渐变</option>
          <option value="radial" className="bg-field">径向渐变</option>
          <option value="polygon" className="bg-field">多边形</option>
        </select>
        {layer.mask ? (
          <>
            <SliderRow
              label="羽化"
              value={layer.mask.feather}
              min={0}
              max={120}
              onChange={(feather) => applyLayerMask(layer.id, { feather })}
            />
            <SliderRow
              label="角度"
              value={layer.mask.angle}
              min={-360}
              max={360}
              onChange={(angle) => applyLayerMask(layer.id, { angle })}
            />
            <label className="flex items-center justify-between text-[10px] text-text-muted">
              反转
              <input
                type="checkbox"
                checked={layer.mask.invert}
                onChange={(event) => applyLayerMask(layer.id, { invert: event.target.checked })}
                className="accent-primary"
              />
            </label>
          </>
        ) : null}
        <div className="flex gap-1.5">
          <button
            type="button"
            disabled={disabled}
            onClick={() => applyLayerMask(layer.id, { kind: layer.mask?.kind ?? 'linear' })}
            className="flex-1 rounded bg-primary/15 px-2 py-1 text-[10px] text-primary disabled:opacity-40"
          >
            应用蒙版
          </button>
          <button
            type="button"
            disabled={disabled || !layer.mask}
            onClick={() => applyLayerMask(layer.id, null)}
            className="rounded px-2 py-1 text-[10px] text-text-muted hover:bg-surface-2 disabled:opacity-40"
          >
            移除
          </button>
        </div>
      </div>
    </div>
  )
}
