/**
 * 画布舞台：缩放/平移、图层渲染、多选与吸附、对齐/组合与导出。
 *
 * 渲染完全基于 DOM/CSS，与主进程的导出共用 `canvas-css` 的样式计算。
 */
import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type JSX,
  type PointerEvent as ReactPointerEvent
} from 'react'
import type { CanvasDocument, CanvasLayer, CanvasRect } from '@shared/domain/canvas'
import {
  imageVisual,
  layerVisual,
  shapeVisual,
  temperatureOverlay,
  textVisual
} from '@shared/lib/canvas-css'
import {
  boundsOfLayers,
  descendantIds,
  isEffectivelyLocked,
  isEffectivelyVisible,
  rectContainsPoint,
  rootSelectedIds,
  selectedLayerIds,
  selectionBounds,
  worldOrigin,
  worldRect
} from '@shared/lib/canvas-ops'
import type { AlignMode } from '@shared/lib/canvas-ops'
import { planCanvasExport } from '@shared/lib/canvas-export-plan'
import { snapBox, SNAP_THRESHOLD } from '@shared/lib/canvas-snap'
import { useWorkspaceStore } from '../../store/workspace.store'
import { Icon } from '../../components/ui/Icon'
import { cn } from '../../lib/format'
import { computeFit } from './layout'

/** 画布工具。 */
type Tool = 'select' | 'region' | 'pan'

/** 合并多个矩形。 */
function unionRects(rects: CanvasRect[]): CanvasRect | null {
  if (rects.length === 0) return null
  let minX = Number.POSITIVE_INFINITY
  let minY = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY
  for (const rect of rects) {
    minX = Math.min(minX, rect.x)
    minY = Math.min(minY, rect.y)
    maxX = Math.max(maxX, rect.x + rect.width)
    maxY = Math.max(maxY, rect.y + rect.height)
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY }
}

/** 一组图层的拖动状态。 */
interface MoveDrag {
  startX: number
  startY: number
  ids: string[]
  origins: Map<string, { x: number; y: number }>
}

/** 开始拖动一组图层；过滤不可见/锁定后为空返回 null。 */
function beginMove(ids: string[], clientX: number, clientY: number): MoveDrag | null {
  const store = useWorkspaceStore.getState()
  const doc = store.doc
  if (!doc) return null
  const roots = rootSelectedIds(doc, ids).filter(
    (id) =>
      Boolean(doc.layers[id]) &&
      isEffectivelyVisible(doc, id) &&
      !isEffectivelyLocked(doc, id)
  )
  const origins = new Map<string, { x: number; y: number }>()
  for (const id of roots) {
    const layer = doc.layers[id]
    if (layer) origins.set(id, { x: layer.transform.x, y: layer.transform.y })
  }
  if (origins.size === 0) return null
  store.beginInteraction()
  return {
    startX: clientX,
    startY: clientY,
    ids: [...origins.keys()],
    origins
  }
}

/** 拖动中的位移、吸附与实时更新。 */
function updateMove(drag: MoveDrag, clientX: number, clientY: number): void {
  const store = useWorkspaceStore.getState()
  const current = store.doc
  if (!current) return
  const zoom = store.zoom
  const rawDx = (clientX - drag.startX) / zoom
  const rawDy = (clientY - drag.startY) / zoom

  // 用拖动起点 + 位移计算世界包围盒，避免读取已经被移动过的当前值。
  const proposed: CanvasRect[] = []
  for (const id of drag.ids) {
    const target = current.layers[id]
    const origin = drag.origins.get(id)
    if (!target || !origin) continue
    const ancestor = worldOrigin(current, id)
    proposed.push({
      x: ancestor.x + origin.x + rawDx,
      y: ancestor.y + origin.y + rawDy,
      width: target.transform.width,
      height: target.transform.height
    })
  }
  let snapDx = 0
  let snapDy = 0
  const union = unionRects(proposed)
  if (union) {
    const moving = new Set(drag.ids.flatMap((id) => descendantIds(current, id)))
    const targets = Object.values(current.layers)
      .filter((item) => item.visible && !moving.has(item.id))
      .map((item) => worldRect(current, item))
    const snap = snapBox(
      union,
      targets,
      { width: current.meta.width, height: current.meta.height },
      SNAP_THRESHOLD / zoom
    )
    snapDx = snap.dx
    snapDy = snap.dy
    store.setSnapGuides(snap.guides)
  }
  const dx = rawDx + snapDx
  const dy = rawDy + snapDy
  store.liveUpdateLayers(
    drag.ids.map((id) => {
      const origin = drag.origins.get(id)!
      return {
        id,
        patch: { transform: { x: origin.x + dx, y: origin.y + dy } }
      }
    })
  )
}

/** 结束拖动。 */
function endMove(): void {
  const store = useWorkspaceStore.getState()
  store.setSnapGuides([])
  store.endInteraction()
}

/** 焦点是否在输入控件、编辑器或按钮中（Space 不应抢占这些控件）。 */
function isEditableTarget(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    Boolean(
      target.closest(
        'input, textarea, select, [contenteditable="true"], .cm-editor, button, a, [role="button"]'
      )
    )
  )
}

/** 焦点是否在文本输入区域（缩放快捷键仍可在按钮聚焦时使用）。 */
function isTextInputTarget(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    Boolean(
      target.closest(
        'input, textarea, select, [contenteditable="true"], .cm-editor'
      )
    )
  )
}

/** 单层渲染。 */
function LayerView({
  doc,
  layer,
  previous,
  locked,
  tool,
  panMode
}: {
  doc: CanvasDocument
  layer: CanvasLayer
  previous?: CanvasLayer
  locked: boolean
  tool: Tool
  /** Space 按下：把事件让给视口平移。 */
  panMode: boolean
}): JSX.Element | null {
  const setLayerSelection = useWorkspaceStore((state) => state.setLayerSelection)
  const toggleLayerSelection = useWorkspaceStore((state) => state.toggleLayerSelection)
  const beginInteraction = useWorkspaceStore((state) => state.beginInteraction)
  const endInteraction = useWorkspaceStore((state) => state.endInteraction)
  const liveUpdateLayers = useWorkspaceStore((state) => state.liveUpdateLayers)
  const zoom = useWorkspaceStore((state) => state.zoom)
  const selectedIds = selectedLayerIds(doc)
  const selected = selectedIds.includes(layer.id)
  const dragRef = useRef<MoveDrag | null>(null)

  if (!layer.visible) return null
  const visual = layerVisual(layer, previous)
  const interactive = !(locked || layer.locked)
  const style = {
    ...visual,
    pointerEvents: interactive ? 'auto' : 'none',
    cursor:
      tool === 'select' && interactive ? 'move' : tool === 'pan' ? 'grab' : 'default'
  } as CSSProperties

  const startDrag = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (tool !== 'select' || panMode || event.altKey || !interactive || event.button !== 0) {
      return
    }
    const additive = event.shiftKey || event.metaKey || event.ctrlKey
    if (additive) {
      event.stopPropagation()
      toggleLayerSelection(layer.id)
      return
    }
    const store = useWorkspaceStore.getState()
    const current = store.doc
    if (!current) return
    const currentIds = selectedLayerIds(current)
    const alreadySelected = currentIds.includes(layer.id)
    if (!alreadySelected) store.setLayerSelection([layer.id])
    const ids = alreadySelected
      ? rootSelectedIds(current, currentIds)
      : [layer.id]
    const move = beginMove(ids, event.clientX, event.clientY)
    if (!move) return
    event.stopPropagation()
    ;(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId)
    dragRef.current = move
  }

  const moveDrag = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (!dragRef.current) return
    updateMove(dragRef.current, event.clientX, event.clientY)
  }

  const endDrag = (): void => {
    if (!dragRef.current) return
    dragRef.current = null
    endMove()
  }

  const startResize = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (!interactive || panMode) return
    event.stopPropagation()
    const target = event.currentTarget
    target.setPointerCapture(event.pointerId)
    const startX = event.clientX
    const startY = event.clientY
    const width = layer.transform.width
    const height = layer.transform.height
    const ratio = width / Math.max(1, height)
    beginInteraction()
    const onMove = (moveEvent: PointerEvent): void => {
      let nextWidth = Math.max(8, width + (moveEvent.clientX - startX) / zoom)
      let nextHeight = Math.max(8, height + (moveEvent.clientY - startY) / zoom)
      if (moveEvent.shiftKey) {
        // Shift 锁定比例。
        if (Math.abs(nextWidth - width) >= Math.abs(nextHeight - height)) {
          nextHeight = Math.max(8, nextWidth / ratio)
        } else {
          nextWidth = Math.max(8, nextHeight * ratio)
        }
      }
      liveUpdateLayers([
        {
          id: layer.id,
          patch: { transform: { width: nextWidth, height: nextHeight } }
        }
      ])
    }
    const onUp = (): void => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      endInteraction()
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }

  let inner: JSX.Element
  if (layer.type === 'group') {
    const children = doc.children[layer.id] ?? []
    inner = (
      <div className="absolute inset-0" style={{ isolation: 'isolate' }}>
        {children.map((id, index) => {
          const child = doc.layers[id]
          return child ? (
            <LayerView
              key={id}
              doc={doc}
              layer={child}
              previous={doc.layers[children[index - 1] ?? '']}
              locked={locked || layer.locked}
              tool={tool}
              panMode={panMode}
            />
          ) : null
        })}
      </div>
    )
  } else if (layer.type === 'text') {
    inner = <div style={textVisual(layer) as CSSProperties}>{layer.text}</div>
  } else if (layer.type === 'shape') {
    inner = <div style={shapeVisual(layer) as CSSProperties} />
  } else {
    const asset = doc.assets[layer.assetId]
    inner = (
      <img
        src={asset?.uri ?? `weiagent-media://media/${layer.assetId}`}
        alt=""
        draggable={false}
        style={imageVisual(layer) as CSSProperties}
      />
    )
  }

  const overlay = temperatureOverlay(layer.adjustments)
  const showResize = selected && selectedIds.length === 1 && layer.type !== 'group'

  return (
    <div
      className="absolute"
      data-layer={layer.id}
      style={style}
      onPointerDown={startDrag}
      onPointerMove={moveDrag}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
    >
      {inner}
      {overlay ? (
        <div
          className="pointer-events-none absolute inset-0"
          style={{
            background: overlay.color,
            opacity: overlay.opacity,
            mixBlendMode: overlay.mixBlendMode as CSSProperties['mixBlendMode']
          }}
        />
      ) : null}
      {selected ? (
        <>
          <div
            className={cn(
              'pointer-events-none absolute inset-0 border',
              layer.type === 'group' ? 'border-dashed border-primary/80' : 'border-primary'
            )}
          />
          {showResize && interactive ? (
            <div
              className="absolute -bottom-1.5 -right-1.5 size-3 cursor-nwse-resize rounded-sm border border-primary bg-white"
              onPointerDown={startResize}
            />
          ) : null}
        </>
      ) : null}
    </div>
  )
}

/** 画布舞台。 */
export function CanvasStage({
  visible = true,
  onToggleInspector,
  inspectorOpen = false
}: {
  /** 单栏模式下当前画布是否可见；用于切换后重新适应视口。 */
  visible?: boolean
  /** three/compact 下打开属性抽屉。 */
  onToggleInspector?: () => void
  /** 属性抽屉是否已打开。 */
  inspectorOpen?: boolean
} = {}): JSX.Element | null {
  const doc = useWorkspaceStore((state) => state.doc)
  const zoom = useWorkspaceStore((state) => state.zoom)
  const panX = useWorkspaceStore((state) => state.panX)
  const panY = useWorkspaceStore((state) => state.panY)
  const pending = useWorkspaceStore((state) => state.pending)
  const fitToken = useWorkspaceStore((state) => state.fitToken)
  const undoCount = useWorkspaceStore((state) => state.undo.length)
  const redoCount = useWorkspaceStore((state) => state.redo.length)
  const historyPending = useWorkspaceStore((state) => state.historyPending)
  const snapGuides = useWorkspaceStore((state) => state.snapGuides)
  const undoDoc = useWorkspaceStore((state) => state.undoDoc)
  const redoDoc = useWorkspaceStore((state) => state.redoDoc)
  const setZoom = useWorkspaceStore((state) => state.setZoom)
  const setPan = useWorkspaceStore((state) => state.setPan)
  const setRegionRect = useWorkspaceStore((state) => state.setRegionRect)
  const setLayerSelection = useWorkspaceStore((state) => state.setLayerSelection)
  const clearLayerSelection = useWorkspaceStore((state) => state.clearLayerSelection)
  const alignSelection = useWorkspaceStore((state) => state.alignSelection)
  const distributeSelection = useWorkspaceStore((state) => state.distributeSelection)
  const groupSelection = useWorkspaceStore((state) => state.groupSelection)
  const ungroupSelection = useWorkspaceStore((state) => state.ungroupSelection)
  const duplicateSelection = useWorkspaceStore((state) => state.duplicateSelection)
  const exportCanvas = useWorkspaceStore((state) => state.exportCanvas)
  const viewportRef = useRef<HTMLDivElement>(null)
  const fittedRef = useRef<number>(-1)
  const [tool, setTool] = useState<Tool>('select')
  const [alignAnchor, setAlignAnchor] = useState<'canvas' | 'selection'>('selection')
  const [spaceDown, setSpaceDown] = useState(false)
  const [exportOpen, setExportOpen] = useState(false)
  const [exportFormat, setExportFormat] = useState<'png' | 'jpeg'>('png')
  const [exportScale, setExportScale] = useState(2)
  const [exportQuality, setExportQuality] = useState(90)
  const [exportSelectionOnly, setExportSelectionOnly] = useState(false)
  const [exportTransparent, setExportTransparent] = useState(false)
  const [marquee, setMarquee] = useState<CanvasRect | null>(null)
  const dragRef = useRef<{
    kind: 'pan' | 'marquee' | 'region' | 'move'
    additive: boolean
    startX: number
    startY: number
    originX: number
    originY: number
    canvasX: number
    canvasY: number
    /** 框选/区域的最新矩形，避免 pointerup 读取过期 state。 */
    area?: CanvasRect | null
    /** 选区内部整体拖动的状态。 */
    move?: MoveDrag | null
  } | null>(null)

  // React 的 onWheel 是被动监听，必须用原生监听才能阻止页面滚动。
  useEffect(() => {
    const viewport = viewportRef.current
    if (!viewport) return
    const onWheel = (event: WheelEvent): void => {
      event.preventDefault()
      const state = useWorkspaceStore.getState()
      const rect = viewport.getBoundingClientRect()
      const cx = event.clientX - rect.left
      const cy = event.clientY - rect.top
      const pointX = (cx - state.panX) / state.zoom
      const pointY = (cy - state.panY) / state.zoom
      const next = Math.min(
        4,
        Math.max(0.05, state.zoom * (event.deltaY < 0 ? 1.1 : 0.9))
      )
      state.setZoom(next)
      state.setPan(cx - pointX * next, cy - pointY * next)
    }
    viewport.addEventListener('wheel', onWheel, { passive: false })
    return () => viewport.removeEventListener('wheel', onWheel)
  }, [])

  // Space 临时切换到平移；输入控件聚焦时不拦截。
  useEffect(() => {
    const down = (event: KeyboardEvent): void => {
      if (event.code !== 'Space' || event.repeat || isEditableTarget(event.target)) return
      event.preventDefault()
      setSpaceDown(true)
    }
    const up = (event: KeyboardEvent): void => {
      if (event.code === 'Space') setSpaceDown(false)
    }
    // 窗口失焦时 keyup 可能丢失，避免卡在平移状态。
    const blur = (): void => setSpaceDown(false)
    window.addEventListener('keydown', down)
    window.addEventListener('keyup', up)
    window.addEventListener('blur', blur)
    return () => {
      window.removeEventListener('keydown', down)
      window.removeEventListener('keyup', up)
      window.removeEventListener('blur', blur)
    }
  }, [])

  /** 让画布完整落入当前视口并居中。 */
  const fitToViewport = (): void => {
    const viewport = viewportRef.current
    const current = useWorkspaceStore.getState().doc
    if (!viewport || !current) return
    if (viewport.clientWidth <= 0 || viewport.clientHeight <= 0) return
    const fit = computeFit(
      current.meta.width,
      current.meta.height,
      viewport.clientWidth,
      viewport.clientHeight
    )
    setZoom(fit.zoom)
    setPan(fit.panX, fit.panY)
  }

  /** 以视口内某点为焦点设置缩放。 */
  const zoomAround = (nextZoom: number, cx: number, cy: number): void => {
    const viewport = viewportRef.current
    if (!viewport) return
    const state = useWorkspaceStore.getState()
    const pointX = (cx - state.panX) / state.zoom
    const pointY = (cy - state.panY) / state.zoom
    const next = Math.min(4, Math.max(0.05, nextZoom))
    state.setZoom(next)
    state.setPan(cx - pointX * next, cy - pointY * next)
  }

  /** 以视口中心缩放。 */
  const zoomBy = (factor: number): void => {
    const viewport = viewportRef.current
    if (!viewport) return
    zoomAround(
      useWorkspaceStore.getState().zoom * factor,
      viewport.clientWidth / 2,
      viewport.clientHeight / 2
    )
  }

  /** 回到 100% 并把画板居中。 */
  const zoomTo100 = (): void => {
    const viewport = viewportRef.current
    const current = useWorkspaceStore.getState().doc
    if (!viewport || !current) return
    const state = useWorkspaceStore.getState()
    state.setZoom(1)
    state.setPan(
      (viewport.clientWidth - current.meta.width) / 2,
      (viewport.clientHeight - current.meta.height) / 2
    )
  }

  // 无修饰键的缩放快捷键（Figma 风格）；Cmd/Ctrl 组合由主进程转发。
  useEffect(() => {
    if (!visible) return
    const onKey = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.altKey) return
      if (event.metaKey || event.ctrlKey) return
      if (isTextInputTarget(event.target)) return
      const store = useWorkspaceStore.getState()
      if (!store.doc || store.pending) return
      if (
        event.code === 'Equal' ||
        event.code === 'NumpadAdd' ||
        event.key === '+'
      ) {
        event.preventDefault()
        zoomBy(1.2)
      } else if (
        event.code === 'Minus' ||
        event.code === 'NumpadSubtract' ||
        event.key === '_'
      ) {
        event.preventDefault()
        zoomBy(1 / 1.2)
      } else if (event.shiftKey && event.code === 'Digit0') {
        event.preventDefault()
        zoomTo100()
      } else if (event.shiftKey && event.code === 'Digit1') {
        event.preventDefault()
        fitToViewport()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [visible])

  // 主进程捕获 Cmd/Ctrl 缩放后转发到这里。
  useEffect(
    () =>
      window.api.app.onCanvasZoomShortcut(({ action }) => {
        if (!useWorkspaceStore.getState().doc) return
        if (action === 'in') zoomBy(1.2)
        else if (action === 'out') zoomBy(1 / 1.2)
        else if (action === 'reset') zoomTo100()
        else if (action === 'fit') fitToViewport()
      }),
    []
  )

  // 画布可见且焦点不在输入框时，让主进程把 Cmd/Ctrl +/-/0/1 转发给画布。
  useEffect(() => {
    if (!visible) {
      void window.api.app.setCanvasZoomCapture(false)
      return
    }
    const sync = (): void => {
      void window.api.app.setCanvasZoomCapture(
        !isTextInputTarget(document.activeElement)
      )
    }
    sync()
    const onFocusOut = (): void => {
      window.setTimeout(sync, 0)
    }
    document.addEventListener('focusin', sync)
    document.addEventListener('focusout', onFocusOut)
    return () => {
      document.removeEventListener('focusin', sync)
      document.removeEventListener('focusout', onFocusOut)
      void window.api.app.setCanvasZoomCapture(false)
    }
  }, [visible])

  // 工作区切换或从单栏标签切回画布时，执行一次适应；手动缩放不被覆盖。
  useEffect(() => {
    if (!visible || fittedRef.current === fitToken) return
    const viewport = viewportRef.current
    const current = useWorkspaceStore.getState().doc
    if (!viewport || !current || viewport.clientWidth <= 0 || viewport.clientHeight <= 0) {
      return
    }
    fittedRef.current = fitToken
    const fit = computeFit(
      current.meta.width,
      current.meta.height,
      viewport.clientWidth,
      viewport.clientHeight
    )
    useWorkspaceStore.getState().setZoom(fit.zoom)
    useWorkspaceStore.getState().setPan(fit.panX, fit.panY)
  }, [fitToken, visible])

  if (!doc) return null

  const selectedIds = selectedLayerIds(doc)
  const multiBox =
    selectedIds.length > 1 ? boundsOfLayers(doc, selectedIds) : null
  const region = doc.selection.rect ?? null
  const polygon = doc.selection.polygon

  const canvasPoint = (
    event: ReactPointerEvent<HTMLDivElement>
  ): { x: number; y: number } => {
    const rect = viewportRef.current?.getBoundingClientRect()
    if (!rect) return { x: 0, y: 0 }
    return {
      x: (event.clientX - rect.left - panX) / zoom,
      y: (event.clientY - rect.top - panY) / zoom
    }
  }

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    // 中键平移；阻止 Chromium 的中键自动滚动。
    const middle = event.button === 1
    if (event.button !== 0 && !middle) return
    if (middle) event.preventDefault()
    const point = canvasPoint(event)
    const panning = middle || tool === 'pan' || spaceDown || event.altKey
    // AI 运行中只允许平移查看，避免本地选择与即将到来的画布推送打架。
    if (pending && !panning) return
    if (panning) {
      dragRef.current = {
        kind: 'pan',
        additive: false,
        startX: event.clientX,
        startY: event.clientY,
        originX: panX,
        originY: panY,
        canvasX: point.x,
        canvasY: point.y
      }
      event.currentTarget.setPointerCapture(event.pointerId)
      return
    }
    const additive = event.shiftKey || event.metaKey || event.ctrlKey
    // 选区内部（含透明空隙）拖动：整体移动已选图层；直接点在图层上仍由 LayerView 处理。
    if (tool === 'select' && !additive && selectedIds.length > 0) {
      const bounds = boundsOfLayers(doc, selectedIds)
      if (bounds && rectContainsPoint(bounds, point)) {
        const move = beginMove(selectedIds, event.clientX, event.clientY)
        if (move) {
          dragRef.current = {
            kind: 'move',
            additive: false,
            startX: event.clientX,
            startY: event.clientY,
            originX: panX,
            originY: panY,
            canvasX: point.x,
            canvasY: point.y,
            move
          }
          event.currentTarget.setPointerCapture(event.pointerId)
          return
        }
      }
    }
    dragRef.current = {
      kind: tool === 'region' ? 'region' : 'marquee',
      additive,
      startX: event.clientX,
      startY: event.clientY,
      originX: panX,
      originY: panY,
      canvasX: point.x,
      canvasY: point.y,
      area: { x: point.x, y: point.y, width: 0, height: 0 }
    }
    event.currentTarget.setPointerCapture(event.pointerId)
    setMarquee({ x: point.x, y: point.y, width: 0, height: 0 })
  }

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const drag = dragRef.current
    if (!drag) return
    if (drag.kind === 'pan') {
      setPan(
        drag.originX + (event.clientX - drag.startX),
        drag.originY + (event.clientY - drag.startY)
      )
      return
    }
    if (drag.kind === 'move') {
      if (drag.move) updateMove(drag.move, event.clientX, event.clientY)
      return
    }
    const point = canvasPoint(event)
    const area = {
      x: Math.min(drag.canvasX, point.x),
      y: Math.min(drag.canvasY, point.y),
      width: Math.abs(point.x - drag.canvasX),
      height: Math.abs(point.y - drag.canvasY)
    }
    drag.area = area
    setMarquee(area)
  }

  const onPointerUp = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const drag = dragRef.current
    dragRef.current = null
    if (!drag) return
    if (drag.kind === 'pan') return
    if (drag.kind === 'move') {
      endMove()
      return
    }
    setMarquee(null)
    // 优先使用拖动过程中记录的区域，避免 pointerup 早于最后一次渲染。
    let area = drag.area ?? null
    if (!area) {
      const point = canvasPoint(event)
      area = {
        x: Math.min(drag.canvasX, point.x),
        y: Math.min(drag.canvasY, point.y),
        width: Math.abs(point.x - drag.canvasX),
        height: Math.abs(point.y - drag.canvasY)
      }
    }
    if (!area || area.width <= 2 || area.height <= 2) {
      if (drag.kind === 'region') setRegionRect(null)
      else if (!drag.additive) clearLayerSelection()
      return
    }
    if (drag.kind === 'region') {
      setRegionRect(area)
      return
    }
    const current = useWorkspaceStore.getState().doc
    if (!current) return
    // 框选图层：按世界包围盒相交命中，去掉已被选中祖先包含的后代。
    const hits = Object.values(current.layers)
      .filter(
        (layer) =>
          isEffectivelyVisible(current, layer.id) &&
          !isEffectivelyLocked(current, layer.id)
      )
      .filter((layer) => {
        const rect = worldRect(current, layer)
        return (
          rect.x < area!.x + area!.width &&
          rect.x + rect.width > area!.x &&
          rect.y < area!.y + area!.height &&
          rect.y + rect.height > area!.y
        )
      })
      .map((layer) => layer.id)
    const roots = rootSelectedIds(current, hits)
    const currentSelected = selectedLayerIds(current)
    if (drag.additive) {
      setLayerSelection([...new Set([...currentSelected, ...roots])])
    } else {
      setLayerSelection(roots)
    }
  }

  const exportPlan = planCanvasExport(doc, {
    format: exportFormat,
    scale: exportScale,
    selectionOnly: exportSelectionOnly,
    selectionBox:
      selectedIds.length > 0 ? boundsOfLayers(doc, selectedIds) : null,
    rectSelection: selectionBounds(doc.selection),
    transparent: exportFormat === 'png' && exportTransparent
  })
  const canExport = exportPlan !== null && !pending
  const transparentAvailable = exportFormat === 'png'

  return (
    <div className="relative flex h-full min-h-0 flex-col overflow-hidden">
      <div className="flex shrink-0 flex-wrap items-center gap-1 border-b border-border px-2 py-1.5">
        {(
          [
            ['select', '选择'],
            ['region', '区域'],
            ['pan', '平移']
          ] as Array<[Tool, string]>
        ).map(([value, label]) => (
          <button
            key={value}
            type="button"
            onClick={() => setTool(value)}
            className={cn(
              'rounded px-2 py-1 text-[10px]',
              tool === value
                ? 'bg-primary/15 text-primary'
                : 'text-text-muted hover:text-text-secondary'
            )}
          >
            {label}
          </button>
        ))}
        <span className="mx-1 h-3 w-px bg-border" />
        <button
          type="button"
          onClick={undoDoc}
          disabled={(undoCount === 0 && !historyPending) || pending}
          title="撤销上一步（⌘/Ctrl+Z）"
          className="flex items-center gap-1 rounded px-1.5 py-1 text-[10px] text-text-muted hover:bg-surface-2 hover:text-text-secondary disabled:opacity-30"
        >
          <Icon name="undo" className="size-3.5" />
          撤销
        </button>
        <button
          type="button"
          onClick={redoDoc}
          disabled={redoCount === 0 || pending}
          title="重做（⇧⌘/Ctrl+Z）"
          className="flex items-center gap-1 rounded px-1.5 py-1 text-[10px] text-text-muted hover:bg-surface-2 hover:text-text-secondary disabled:opacity-30"
        >
          <Icon name="redo" className="size-3.5" />
          重做
        </button>
        <span className="mx-1 h-3 w-px bg-border" />

        <button
          type="button"
          onClick={() => setAlignAnchor((value) => (value === 'canvas' ? 'selection' : 'canvas'))}
          title="切换对齐基准"
          className="rounded px-1.5 py-1 text-[10px] text-text-muted hover:bg-surface-2 hover:text-text-secondary"
        >
          基准:{alignAnchor === 'canvas' ? '画布' : '选区'}
        </button>
        {(
          [
            ['left', '⇤', '左对齐'],
            ['hcenter', '↔', '水平居中'],
            ['right', '⇥', '右对齐'],
            ['top', '⤒', '顶部对齐'],
            ['vcenter', '↕', '垂直居中'],
            ['bottom', '⤓', '底部对齐']
          ] as Array<[AlignMode, string, string]>
        ).map(([mode, label, title]) => (
          <button
            key={mode}
            type="button"
            title={title}
            aria-label={title}
            disabled={selectedIds.length < 2 || pending}
            onClick={() => alignSelection(mode, alignAnchor)}
            className="rounded px-1.5 py-1 text-[11px] text-text-muted hover:bg-surface-2 hover:text-text-secondary disabled:opacity-30"
          >
            {label}
          </button>
        ))}
        <button
          type="button"
          title="水平等距分布"
          aria-label="水平等距分布"
          disabled={selectedIds.length < 3 || pending}
          onClick={() => distributeSelection('horizontal')}
          className="rounded px-1.5 py-1 text-[11px] text-text-muted hover:bg-surface-2 hover:text-text-secondary disabled:opacity-30"
        >
          ⇹
        </button>
        <button
          type="button"
          title="垂直等距分布"
          aria-label="垂直等距分布"
          disabled={selectedIds.length < 3 || pending}
          onClick={() => distributeSelection('vertical')}
          className="rounded px-1.5 py-1 text-[11px] text-text-muted hover:bg-surface-2 hover:text-text-secondary disabled:opacity-30"
        >
          ⇳
        </button>
        <span className="mx-1 h-3 w-px bg-border" />
        <button
          type="button"
          disabled={selectedIds.length < 2 || pending}
          onClick={groupSelection}
          className="rounded px-1.5 py-1 text-[10px] text-text-muted hover:bg-surface-2 hover:text-text-secondary disabled:opacity-30"
        >
          组合
        </button>
        <button
          type="button"
          disabled={
            pending ||
            !selectedIds.some((id) => doc.layers[id]?.type === 'group')
          }
          onClick={ungroupSelection}
          className="rounded px-1.5 py-1 text-[10px] text-text-muted hover:bg-surface-2 hover:text-text-secondary disabled:opacity-30"
        >
          拆组
        </button>
        <button
          type="button"
          title="复制（⌘/Ctrl+D）"
          aria-label="复制"
          disabled={selectedIds.length === 0 || pending}
          onClick={duplicateSelection}
          className="flex items-center rounded px-1.5 py-1 text-text-muted hover:bg-surface-2 hover:text-text-secondary disabled:opacity-30"
        >
          <Icon name="copy" className="size-3.5" />
        </button>

        <span className="mx-1 h-3 w-px bg-border" />
        <button
          type="button"
          onClick={() => zoomBy(1 / 1.2)}
          className="rounded px-1.5 text-xs text-text-muted hover:text-text-secondary"
          aria-label="缩小"
          title="缩小（- 或 ⌘/Ctrl −）"
        >
          −
        </button>
        <span className="w-9 text-center font-mono text-[10px] text-text-muted">
          {Math.round(zoom * 100)}%
        </span>
        <button
          type="button"
          onClick={() => zoomBy(1.2)}
          className="rounded px-1.5 text-xs text-text-muted hover:text-text-secondary"
          aria-label="放大"
          title="放大（+ 或 ⌘/Ctrl +）"
        >
          +
        </button>
        <button
          type="button"
          onClick={fitToViewport}
          className="rounded px-1.5 text-[10px] text-text-muted hover:text-text-secondary"
          title="适应视口（Shift+1 或 ⌘/Ctrl+1）"
        >
          适应
        </button>
        <button
          type="button"
          onClick={zoomTo100}
          className="rounded px-1.5 text-[10px] text-text-muted hover:text-text-secondary"
          title="回到 100%（Shift+0 或 ⌘/Ctrl+0）"
        >
          100%
        </button>

        <div className="ml-auto flex items-center gap-1">
          <button
            type="button"
            disabled={pending}
            onClick={() => setExportOpen((value) => !value)}
            className={cn(
              'flex items-center gap-1 rounded px-1.5 py-1 text-[10px]',
              exportOpen
                ? 'bg-primary/15 text-primary'
                : 'text-text-muted hover:bg-surface-2 hover:text-text-secondary'
            )}
            title="导出 PNG/JPG"
          >
            <Icon name="download" className="size-3.5" />
            导出
          </button>
          {onToggleInspector ? (
            <button
              type="button"
              onClick={onToggleInspector}
              className={cn(
                'flex items-center gap-1 rounded px-1.5 py-1 text-[10px]',
                inspectorOpen
                  ? 'bg-primary/15 text-primary'
                  : 'text-text-muted hover:text-text-secondary'
              )}
              title="属性面板"
            >
              <Icon name="sliders" className="size-3.5" />
              属性
            </button>
          ) : null}
          {pending ? (
            <span className="inline-flex items-center gap-1 font-mono text-[9px] text-cyan">
              <span className="size-1.5 animate-pulse rounded-full bg-cyan" />
              AI 编辑中
            </span>
          ) : null}
        </div>
      </div>

      {exportOpen ? (
        <div className="absolute right-2 top-10 z-20 w-56 space-y-2 rounded-lg border border-border bg-surface-1 p-2.5 text-[10px] shadow-xl">
          <div className="flex items-center justify-between">
            <span className="font-mono uppercase tracking-wider text-text-muted">导出</span>
            <button
              type="button"
              onClick={() => setExportOpen(false)}
              className="text-text-muted hover:text-text-secondary"
              aria-label="关闭导出面板"
            >
              ×
            </button>
          </div>
          <div className="flex gap-1">
            {(['png', 'jpeg'] as const).map((format) => (
              <button
                key={format}
                type="button"
                onClick={() => setExportFormat(format)}
                className={cn(
                  'flex-1 rounded border px-2 py-1',
                  exportFormat === format
                    ? 'border-primary/40 bg-primary/15 text-primary'
                    : 'border-border text-text-muted'
                )}
              >
                {format === 'png' ? 'PNG' : 'JPG'}
              </button>
            ))}
          </div>
          <div className="flex gap-1">
            {([1, 2, 3] as const).map((scale) => (
              <button
                key={scale}
                type="button"
                onClick={() => setExportScale(scale)}
                className={cn(
                  'flex-1 rounded border px-2 py-1',
                  exportScale === scale
                    ? 'border-primary/40 bg-primary/15 text-primary'
                    : 'border-border text-text-muted'
                )}
              >
                {scale}x
              </button>
            ))}
          </div>
          <label className="flex items-center justify-between text-text-muted">
            仅导出选区
            <input
              type="checkbox"
              checked={exportSelectionOnly}
              disabled={
                selectedIds.length === 0 &&
                !region &&
                !(doc.selection.polygon && doc.selection.polygon.length > 2)
              }
              onChange={(event) => setExportSelectionOnly(event.target.checked)}
              className="accent-primary"
            />
          </label>
          <label className="flex items-center justify-between text-text-muted">
            透明背景
            <input
              type="checkbox"
              checked={exportTransparent && transparentAvailable}
              disabled={!transparentAvailable}
              onChange={(event) => setExportTransparent(event.target.checked)}
              className="accent-primary"
            />
          </label>
          {exportFormat === 'jpeg' ? (
            <label className="block text-text-muted">
              JPG 质量 {exportQuality}
              <input
                type="range"
                min={40}
                max={100}
                value={exportQuality}
                onChange={(event) => setExportQuality(Number(event.target.value))}
                className="mt-0.5 w-full accent-primary"
              />
            </label>
          ) : null}
          <p className="text-text-muted">
            {exportPlan
              ? `${exportPlan.outputWidth}×${exportPlan.outputHeight}（${Math.round(
                  exportPlan.effectiveScale * 100
                )}%）`
              : '请先选择图层或区域'}
          </p>
          <button
            type="button"
            disabled={!canExport}
            onClick={() => {
              setExportOpen(false)
              void exportCanvas({
                format: exportFormat,
                scale: exportScale,
                quality: exportQuality,
                transparent: transparentAvailable && exportTransparent,
                selectionOnly: exportSelectionOnly
              })
            }}
            className="flex w-full items-center justify-center gap-1 rounded bg-primary/20 px-2 py-1.5 text-[10px] text-primary disabled:opacity-40"
          >
            <Icon name="download" className="size-3" />
            导出并保存
          </button>
        </div>
      ) : null}

      <div
        ref={viewportRef}
        className={cn(
          'relative min-h-0 flex-1 overflow-hidden bg-void/60',
          tool === 'pan' || spaceDown
            ? 'cursor-grab'
            : tool === 'region'
              ? 'cursor-crosshair'
              : 'cursor-default'
        )}
        style={{
          backgroundImage:
            'radial-gradient(circle, rgba(255,255,255,0.06) 1px, transparent 1px)',
          backgroundSize: '20px 20px'
        }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onAuxClick={(event) => {
          // 中键平移后抑制 Chromium 的自动滚动。
          if (event.button === 1) event.preventDefault()
        }}
      >
        <div
          className="absolute origin-top-left shadow-2xl ring-1 ring-black/10"
          style={{
            left: panX,
            top: panY,
            width: doc.meta.width,
            height: doc.meta.height,
            transform: `scale(${zoom})`,
            background: doc.meta.background
          }}
        >
          {doc.rootOrder.map((id, index) => {
            const layer = doc.layers[id]
            return layer ? (
              <LayerView
                key={id}
                doc={doc}
                layer={layer}
                previous={doc.layers[doc.rootOrder[index - 1] ?? '']}
                locked={pending}
                tool={tool}
                panMode={spaceDown}
              />
            ) : null
          })}
        </div>

        {multiBox ? (
          <div
            className="pointer-events-none absolute border border-dashed border-primary/70"
            style={{
              left: panX + multiBox.x * zoom,
              top: panY + multiBox.y * zoom,
              width: multiBox.width * zoom,
              height: multiBox.height * zoom
            }}
          />
        ) : null}

        {(marquee ?? region) ? (
          <div
            className="pointer-events-none absolute border border-dashed border-cyan bg-cyan/10"
            style={{
              left: panX + (marquee ?? region)!.x * zoom,
              top: panY + (marquee ?? region)!.y * zoom,
              width: (marquee ?? region)!.width * zoom,
              height: (marquee ?? region)!.height * zoom
            }}
          />
        ) : null}

        {snapGuides.map((guide, index) =>
          guide.axis === 'x' ? (
            <div
              key={`x-${index}`}
              className="pointer-events-none absolute top-0 h-full w-px bg-cyan/70"
              style={{ left: panX + guide.position * zoom }}
            />
          ) : (
            <div
              key={`y-${index}`}
              className="pointer-events-none absolute left-0 h-px w-full bg-cyan/70"
              style={{ top: panY + guide.position * zoom }}
            />
          )
        )}

        {polygon && polygon.length > 2 ? (
          <svg className="pointer-events-none absolute inset-0 size-full">
            <polygon
              points={polygon
                .map((point) => `${panX + point.x * zoom},${panY + point.y * zoom}`)
                .join(' ')}
              fill="rgba(34,211,238,0.08)"
              stroke="rgb(34,211,238)"
              strokeDasharray="4 3"
            />
          </svg>
        ) : null}
      </div>
    </div>
  )
}
