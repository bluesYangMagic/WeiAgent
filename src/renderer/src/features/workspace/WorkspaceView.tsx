/**
 * AI 设计与编码工作台。
 *
 * 宽度由 `layout.ts` 统一计算：
 * - ≥904：对话 | 工作区（画布 / 代码 tab 切换），属性与文件树走抽屉；
 * - <904：单栏标签，三种面板保持挂载（隐藏），避免丢失草稿与编辑器状态。
 */
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type PointerEvent
} from 'react'
import { useWorkspaceStore } from '../../store/workspace.store'
import { useAppStore } from '../../store/app.store'
import { Icon } from '../../components/ui/Icon'
import { cn } from '../../lib/format'
import {
  LAYER_MIN,
  LAYER_WIDTH,
  LEFT_MIN,
  STAGE_MIN,
  clamp,
  compactLayerWidth,
  computeWorkspaceLayout,
  maxLeftWidth
} from './layout'
import { layoutMemory } from './layout-memory'
import { CanvasStage } from './CanvasStage'
import { InspectorPanel, LayerPanel } from './CanvasPanels'
import { CodePane } from './CodePane'
import { CodeChatPane } from './CodeChatPane'
import { WorkspaceChatPane } from './WorkspaceChatPane'

const PANE_META = {
  chat: { label: '对话', icon: 'chat' },
  canvas: { label: '画布', icon: 'layers' },
  code: { label: '代码', icon: 'code' }
} as const

type CompactPane = keyof typeof PANE_META

/** 工作台面板 tab，复用紧凑模式的按钮样式。 */
function PaneTabs({
  keys,
  active,
  onSelect
}: {
  keys: CompactPane[]
  active: CompactPane
  onSelect: (key: CompactPane) => void
}): JSX.Element {
  return (
    <div role="tablist" aria-label="工作台面板" className="flex items-center gap-1">
      {keys.map((key) => {
        const item = PANE_META[key]
        return (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={active === key}
            onClick={() => onSelect(key)}
            className={cn(
              'flex h-7 items-center gap-1 rounded px-2 text-[10px]',
              active === key
                ? 'bg-primary/15 text-primary'
                : 'text-text-muted hover:bg-surface-2 hover:text-text-secondary'
            )}
          >
            <Icon name={item.icon} className="size-3.5" />
            {item.label}
          </button>
        )
      })}
    </div>
  )
}

/** 工作台视图。 */
export function WorkspaceView(): JSX.Element {
  const initialize = useWorkspaceStore((state) => state.initialize)
  const list = useWorkspaceStore((state) => state.list)
  const activeKind = useWorkspaceStore((state) => state.activeKind)
  const activeId = useWorkspaceStore((state) => state.activeId)
  const record = useWorkspaceStore((state) => state.record)
  const codeActiveId = useWorkspaceStore((state) => state.codeActiveId)
  const codeRecord = useWorkspaceStore((state) => state.codeRecord)
  const pending = useWorkspaceStore((state) => state.pending)
  const undoCount = useWorkspaceStore((state) => state.undo.length)
  const redoCount = useWorkspaceStore((state) => state.redo.length)
  const historyPending = useWorkspaceStore((state) => state.historyPending)
  const select = useWorkspaceStore((state) => state.select)
  const selectCode = useWorkspaceStore((state) => state.selectCode)
  const setActiveKind = useWorkspaceStore((state) => state.setActiveKind)
  const create = useWorkspaceStore((state) => state.create)
  const remove = useWorkspaceStore((state) => state.remove)
  const rename = useWorkspaceStore((state) => state.rename)
  const setModel = useWorkspaceStore((state) => state.setModel)
  const undoDoc = useWorkspaceStore((state) => state.undoDoc)
  const redoDoc = useWorkspaceStore((state) => state.redoDoc)
  const providers = useAppStore((state) => state.providers)
  const notify = useAppStore((state) => state.notify)

  const [available, setAvailable] = useState(0)
  const [prefLeft, setPrefLeft] = useState<number | null>(() =>
    layoutMemory.getLeft()
  )
  const [layerWidth, setLayerWidth] = useState<number | null>(() =>
    layoutMemory.getLayer()
  )
  const [activePane, setActivePane] = useState<CompactPane>(
    () => useAppStore.getState().settings.workspacePane
  )
  const [inspectorOpen, setInspectorOpen] = useState(false)
  const [editingWorkspace, setEditingWorkspace] = useState(false)
  const [titleDraft, setTitleDraft] = useState('')
  const bodyRef = useRef<HTMLDivElement>(null)
  const dragRef = useRef<{ startX: number; base: number } | null>(null)
  const layerDragRef = useRef<{ startX: number; base: number } | null>(null)

  // 未拖拽过时由 layout 使用 40% 默认；拖拽过则使用会话记忆的像素宽度。
  const layout = useMemo(
    () => computeWorkspaceLayout(available, prefLeft ?? undefined),
    [available, prefLeft]
  )
  const canvasPaneWidth = layout.mode === 'split' ? layout.center : available
  const layerMax = Math.max(LAYER_MIN, canvasPaneWidth - STAGE_MIN)
  const layerPaneWidth = clamp(
    layerWidth ?? (layout.mode === 'split' ? LAYER_WIDTH : compactLayerWidth(available)),
    LAYER_MIN,
    layerMax
  )
  const canvasVisible =
    layout.mode === 'split' ? activeKind === 'canvas' : activePane === 'canvas'
  const activeRecord = activeKind === 'canvas' ? record : codeRecord
  const activeWorkspaceId = activeKind === 'canvas' ? activeId : codeActiveId
  const activeList = list.filter((item) => item.kind === activeKind)

  useEffect(() => {
    void initialize()
  }, [initialize])

  // 属性抽屉支持 Escape 关闭。
  useEffect(() => {
    if (!inspectorOpen) return
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setInspectorOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [inspectorOpen])

  // 画布快捷键；使用冒泡阶段，CodeMirror/输入框优先处理自己的按键。
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || !canvasVisible) return
      const target = event.target as HTMLElement | null
      if (
        target?.closest(
          'input, textarea, select, [contenteditable="true"], .cm-editor'
        )
      ) {
        return
      }
      const store = useWorkspaceStore.getState()
      if (store.pending) return
      const key = event.key.toLowerCase()
      const mod = event.metaKey || event.ctrlKey

      if (mod && !event.altKey) {
        if (key === 'z') {
          event.preventDefault()
          if (event.shiftKey) store.redoDoc()
          else store.undoDoc()
        } else if (key === 'y' && !event.shiftKey) {
          event.preventDefault()
          store.redoDoc()
        } else if (key === 'd') {
          event.preventDefault()
          store.duplicateSelection()
        } else if (key === 'g') {
          event.preventDefault()
          if (event.shiftKey) store.ungroupSelection()
          else store.groupSelection()
        } else if (key === 'c') {
          event.preventDefault()
          store.copySelection()
        } else if (key === 'v') {
          event.preventDefault()
          store.pasteSelection()
        } else if (key === 'a') {
          event.preventDefault()
          store.selectAllLayers()
        }
        return
      }

      if (event.altKey) return
      if (key === 'delete' || key === 'backspace') {
        event.preventDefault()
        store.deleteSelected()
      } else if (key === 'escape') {
        store.clearLayerSelection()
      } else if (key.startsWith('arrow')) {
        const step = event.shiftKey ? 10 : 1
        const delta =
          key === 'arrowleft'
            ? [-step, 0]
            : key === 'arrowright'
              ? [step, 0]
              : key === 'arrowup'
                ? [0, -step]
                : [0, step]
        event.preventDefault()
        store.nudgeSelection(delta[0]!, delta[1]!)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [canvasVisible])

  // 首次绘制前同步测量，避免先渲染一帧单栏再跳三栏。
  useLayoutEffect(() => {
    const width = bodyRef.current?.clientWidth ?? 0
    if (width > 0) setAvailable(width)
  }, [])

  useEffect(() => {
    const body = bodyRef.current
    if (!body) return
    let timer: ReturnType<typeof setTimeout> | null = null
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? 0
      if (timer) clearTimeout(timer)
      // 侧栏有 200ms 宽度过渡；防抖避免布局在两档之间抖动。
      timer = setTimeout(() => setAvailable(width), 120)
    })
    observer.observe(body)
    return () => {
      observer.disconnect()
      if (timer) clearTimeout(timer)
    }
  }, [])

  const startResize = (event: PointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return
    event.preventDefault()
    ;(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId)
    dragRef.current = { startX: event.clientX, base: layout.left }
  }
  const moveResize = (event: PointerEvent<HTMLDivElement>): void => {
    const drag = dragRef.current
    if (!drag) return
    const next = clamp(
      drag.base + (event.clientX - drag.startX),
      LEFT_MIN,
      maxLeftWidth(available)
    )
    setPrefLeft(next)
    layoutMemory.setLeft(next)
  }
  const endResize = (): void => {
    dragRef.current = null
  }

  const startLayerResize = (event: PointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return
    event.preventDefault()
    ;(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId)
    layerDragRef.current = { startX: event.clientX, base: layerPaneWidth }
  }
  const moveLayerResize = (event: PointerEvent<HTMLDivElement>): void => {
    const drag = layerDragRef.current
    if (!drag) return
    const next = clamp(
      drag.base + (event.clientX - drag.startX),
      LAYER_MIN,
      layerMax
    )
    setLayerWidth(next)
    layoutMemory.setLayer(next)
  }
  const endLayerResize = (): void => {
    layerDragRef.current = null
  }

  const provider = providers.find((item) => item.id === activeRecord?.providerId)
  const models = provider?.models ?? []
  const adapterSupported =
    !provider || provider.adapter === 'openai' || provider.adapter === 'openai-compatible'

  const beginWorkspaceRename = (): void => {
    if (!activeRecord || !activeWorkspaceId) return
    setEditingWorkspace(true)
    setTitleDraft(activeRecord.title)
  }
  const commitWorkspaceRename = (): void => {
    const value = titleDraft.trim()
    setEditingWorkspace(false)
    if (!activeWorkspaceId || !value) return
    void rename(activeKind, activeWorkspaceId, value)
  }
  const cancelWorkspaceRename = (): void => {
    setEditingWorkspace(false)
  }

  const selectPane = (key: CompactPane): void => {
    setActivePane(key)
    if (key === 'chat') return
    void setActiveKind(key)
  }

  // 左侧标题头跟随当前工作区；两个助手都保持挂载以保留草稿与滚动位置。
  const canvasAssistantActive = activeKind === 'canvas'
  const chatMeta = PANE_META[activeKind]
  const chatTitle = activeRecord?.title?.trim() || '未命名工作区'
  const chatPane = (
    <section
      className={cn(
        'relative h-full min-h-0 min-w-0 flex-col overflow-hidden',
        layout.mode === 'split' ? 'flex' : activePane === 'chat' ? 'flex' : 'hidden'
      )}
      style={layout.mode === 'split' ? { width: layout.left } : undefined}
    >
      <div className="shrink-0 border-b border-border px-3 py-1.5">
        <div className="flex items-center gap-2">
          <Icon
            name={chatMeta.icon}
            className={cn(
              'size-3.5',
              activeKind === 'canvas' ? 'text-primary' : 'text-cyan'
            )}
          />
          <span
            aria-live="polite"
            className="min-w-0 truncate text-[11px] font-medium text-text-primary"
          >
            {chatTitle}
          </span>
        </div>
        <p className="mt-0.5 truncate text-[10px] text-text-muted">
          {activeKind === 'canvas'
            ? '画布工作区 · 只操作画布'
            : '代码工作区 · 只改代码目录'}
        </p>
      </div>
      <div className="relative min-h-0 min-w-0 flex-1 overflow-hidden">
        <div
          aria-hidden={!canvasAssistantActive}
          className="absolute inset-0 flex min-h-0 min-w-0 flex-col"
          style={{
            visibility: canvasAssistantActive ? 'visible' : 'hidden',
            pointerEvents: canvasAssistantActive ? 'auto' : 'none'
          }}
        >
          <WorkspaceChatPane />
        </div>
        <div
          aria-hidden={canvasAssistantActive}
          className="absolute inset-0 flex min-h-0 min-w-0 flex-col"
          style={{
            visibility: canvasAssistantActive ? 'hidden' : 'visible',
            pointerEvents: canvasAssistantActive ? 'none' : 'auto'
          }}
        >
          <CodeChatPane />
        </div>
      </div>
    </section>
  )

  const canvasPane = (
    <section
      className={cn(
        'relative h-full min-h-0 min-w-0 flex-col overflow-hidden',
        layout.mode === 'split'
          ? activeKind === 'canvas'
            ? 'flex flex-1'
            : 'hidden'
          : activePane === 'canvas'
            ? 'flex'
            : 'hidden'
      )}
    >
      <div className="flex h-full min-h-0 min-w-0">
        <div
          className="h-full min-h-0 shrink-0 overflow-hidden"
          style={{ width: layerPaneWidth }}
        >
          <LayerPanel />
        </div>
        <div
          className="group relative w-1.5 shrink-0 cursor-col-resize"
          onPointerDown={startLayerResize}
          onPointerMove={moveLayerResize}
          onPointerUp={endLayerResize}
          onPointerCancel={endLayerResize}
          role="separator"
          aria-label="调整图层栏宽度"
        >
          <span className="absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-border group-hover:bg-primary/60" />
        </div>
        <div className="relative h-full min-h-0 min-w-0 flex-1 overflow-hidden">
          <CanvasStage
            visible={canvasVisible}
            onToggleInspector={() => setInspectorOpen((value) => !value)}
            inspectorOpen={inspectorOpen}
          />
        </div>
      </div>
      {inspectorOpen ? (
        <aside className="absolute right-0 top-0 z-20 flex h-full w-60 flex-col border-l border-border bg-surface-1 shadow-xl">
          <div className="flex h-8 shrink-0 items-center justify-between border-b border-border px-2">
            <span className="font-mono text-[10px] uppercase tracking-wider text-text-muted">
              属性
            </span>
            <button
              type="button"
              onClick={() => setInspectorOpen(false)}
              className="rounded p-0.5 text-text-muted hover:bg-surface-2"
              aria-label="关闭属性面板"
            >
              <Icon name="close" className="size-3.5" />
            </button>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto">
            <InspectorPanel />
          </div>
        </aside>
      ) : null}
    </section>
  )

  const codePane = (
    <section
      className={cn(
        'relative h-full min-h-0 min-w-0 flex-col overflow-hidden',
        layout.mode === 'split'
          ? activeKind === 'code'
            ? 'flex flex-1'
            : 'hidden'
          : activePane === 'code'
            ? 'flex'
            : 'hidden'
      )}
    >
      <CodePane
        visible={layout.mode === 'split' ? activeKind === 'code' : activePane === 'code'}
      />
    </section>
  )

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden">
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-1.5">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <Icon name="workspace" className="size-4 shrink-0 text-primary" />
          <span className="text-[11px] font-medium text-text-primary">工作台</span>
          <select
            value={activeWorkspaceId ?? ''}
            onChange={(event) => {
              const id = event.target.value
              if (!id) return
              if (activeKind === 'canvas') void select(id)
              else void selectCode(id)
            }}
            className="h-7 w-[168px] min-w-0 rounded border border-border bg-field px-2 text-[11px] text-text-primary focus:border-primary focus:outline-none"
            aria-label="选择工作区"
          >
            {activeList.map((item) => (
              <option key={item.id} value={item.id} className="bg-field">
                {item.title}
              </option>
            ))}
          </select>

          {editingWorkspace ? (
            <input
              autoFocus
              maxLength={200}
              value={titleDraft}
              onChange={(event) => setTitleDraft(event.target.value)}
              onBlur={commitWorkspaceRename}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) return
                if (event.key === 'Enter') commitWorkspaceRename()
                if (event.key === 'Escape') cancelWorkspaceRename()
              }}
              className="h-7 w-[140px] rounded border border-border bg-field px-2 text-[11px] text-text-primary focus:border-primary focus:outline-none"
              aria-label="重命名工作区"
            />
          ) : (
            <>
              <span
                aria-live="polite"
                className="max-w-[160px] min-w-0 truncate text-[11px] font-medium text-text-primary"
              >
                {activeRecord?.title?.trim() || '未命名工作区'}
              </span>
              <button
                type="button"
                onClick={beginWorkspaceRename}
                disabled={!activeRecord || !activeWorkspaceId}
                className="flex size-7 items-center justify-center rounded text-text-muted hover:bg-surface-2 hover:text-text-secondary disabled:opacity-40"
                title="重命名工作区"
                aria-label="重命名工作区"
              >
                <Icon name="pencil" className="size-3.5" />
              </button>
            </>
          )}

          <span className="mx-0.5 h-4 w-px bg-border" aria-hidden="true" />

          <button
            type="button"
            onClick={() => void create(activeKind)}
            className="flex size-7 items-center justify-center rounded text-text-muted hover:bg-surface-2 hover:text-text-secondary"
            title={activeKind === 'canvas' ? '新建画布工作区' : '新建代码工作区'}
            aria-label={activeKind === 'canvas' ? '新建画布工作区' : '新建代码工作区'}
          >
            <Icon name="plus" className="size-4" />
          </button>
          <button
            type="button"
            disabled={!activeRecord || !activeWorkspaceId}
            onClick={() => {
              if (!activeRecord || !activeWorkspaceId) return
              const message =
                activeKind === 'canvas'
                  ? `删除画布工作区「${activeRecord.title}」？只删除画布与画布对话，不影响代码工作区。`
                  : `删除代码工作区「${activeRecord.title}」？只删除代码对话与目录绑定，不删除磁盘项目文件，不影响画布工作区。`
              if (confirm(message)) void remove(activeKind, activeWorkspaceId)
            }}
            className="flex size-7 items-center justify-center rounded text-danger/80 hover:bg-danger/10 disabled:opacity-40"
            title={activeKind === 'canvas' ? '删除画布工作区' : '删除代码工作区'}
            aria-label={activeKind === 'canvas' ? '删除画布工作区' : '删除代码工作区'}
          >
            <Icon name="trash" className="size-3.5" />
          </button>
        </div>

        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <select
            value={activeRecord?.providerId ?? ''}
            onChange={(event) => {
              const nextProvider = providers.find((item) => item.id === event.target.value)
              const nextModel = nextProvider?.models[0]?.id ?? null
              void setModel(activeKind, event.target.value || null, nextModel)
            }}
            className="h-7 w-[128px] min-w-0 rounded border border-border bg-field px-2 text-[11px] text-text-primary focus:border-primary focus:outline-none"
            aria-label="选择供应商"
          >
            <option value="" className="bg-field">
              选择供应商
            </option>
            {providers
              .filter((item) => item.hasKey)
              .map((item) => (
                <option key={item.id} value={item.id} className="bg-field">
                  {item.label}
                </option>
              ))}
          </select>
          <select
            value={activeRecord?.model ?? ''}
            onChange={(event) => {
              if (!activeRecord?.providerId) {
                notify('error', '请先选择供应商')
                return
              }
              void setModel(
                activeKind,
                activeRecord.providerId,
                event.target.value || null
              )
            }}
            className="h-7 w-[168px] min-w-0 rounded border border-border bg-field px-2 text-[11px] text-text-primary focus:border-primary focus:outline-none"
            aria-label="选择模型"
          >
            <option value="" className="bg-field">
              选择模型
            </option>
            {models.map((item) => (
              <option key={item.id} value={item.id} className="bg-field">
                {item.label}
              </option>
            ))}
          </select>
          {activeKind === 'canvas' ? (
            <>
              <button
                type="button"
                title="撤销"
                disabled={(undoCount === 0 && !historyPending) || pending}
                onClick={undoDoc}
                className="flex size-7 items-center justify-center rounded text-text-muted hover:bg-surface-2 disabled:opacity-30"
              >
                <Icon name="undo" className="size-3.5" />
              </button>
              <button
                type="button"
                title="重做"
                disabled={redoCount === 0 || pending}
                onClick={redoDoc}
                className="flex size-7 items-center justify-center rounded text-text-muted hover:bg-surface-2 disabled:opacity-30"
              >
                <Icon name="redo" className="size-3.5" />
              </button>
            </>
          ) : null}
        </div>
      </header>

      {!adapterSupported ? (
        <div className="shrink-0 border-b border-warning/25 bg-warning/[0.07] px-3 py-1 text-[10px] text-warning">
          当前供应商适配器不支持工具调用；工作台需要 OpenAI 或 OpenAI 兼容模型。
        </div>
      ) : null}

      {layout.mode === 'compact' ? (
        <div className="flex shrink-0 flex-wrap items-center gap-1 border-b border-border px-2 py-1.5">
          <PaneTabs
            keys={['chat', 'canvas', 'code']}
            active={activePane}
            onSelect={selectPane}
          />
          <span className="ml-auto text-[9px] text-text-muted">窗口较窄，单栏显示</span>
        </div>
      ) : null}

      <div
        ref={bodyRef}
        className="flex min-h-0 min-w-0 flex-1 overflow-hidden"
      >
        {layout.mode === 'split' ? (
          <>
            {chatPane}
            <div
              className="group relative w-2 shrink-0 cursor-col-resize"
              onPointerDown={startResize}
              onPointerMove={moveResize}
              onPointerUp={endResize}
              onPointerCancel={endResize}
              role="separator"
              aria-label="调整对话栏宽度"
            >
              <span className="absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-border group-hover:bg-primary/60" />
            </div>
            <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
              <div className="flex shrink-0 items-center gap-1 border-b border-border px-2 py-1.5">
                <PaneTabs
                  keys={['canvas', 'code']}
                  active={activeKind}
                  onSelect={selectPane}
                />
                <span className="ml-auto text-[9px] text-text-muted">
                  画布 / 代码 独立工作区
                </span>
              </div>
              <div className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden">
                {canvasPane}
                {codePane}
              </div>
            </div>
          </>
        ) : (
          <div className="relative flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
            {chatPane}
            {canvasPane}
            {codePane}
          </div>
        )}
      </div>
    </div>
  )
}
