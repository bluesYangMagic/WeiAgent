/**
 * 代码面板：文件树、多标签编辑、Diff 审查、终端、预览与视觉比对。
 */
import {
  lazy,
  Suspense,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type PointerEvent
} from 'react'
import type { CodeFileNode, GeneratedFile } from '@shared/domain/workspace'
import type { DiffOp } from '@shared/lib/diff'
import { diffLines } from '@shared/lib/diff'
import { useWorkspaceStore } from '../../store/workspace.store'
import { Icon } from '../../components/ui/Icon'
import { cn } from '../../lib/format'
import { clamp } from './layout'
import { layoutMemory } from './layout-memory'

const CodeEditor = lazy(() => import('./CodeEditor'))

/** 统一路径分隔符，便于跨平台比较祖先关系。 */
export function normalizeTreePath(path: string): string {
  return path.replace(/\\/g, '/')
}

/** `file` 是否位于目录 `directory` 之下。 */
export function isAncestorPath(directory: string, file: string): boolean {
  const dir = normalizeTreePath(directory).replace(/\/+$/, '')
  const target = normalizeTreePath(file)
  return target.startsWith(`${dir}/`)
}

function TreeNode({
  node,
  depth,
  activePath,
  reveal,
  onOpen
}: {
  node: CodeFileNode
  depth: number
  activePath: string | null
  /** 树当前是否可见；抽屉重新打开时也要滚动到选中文件。 */
  reveal: boolean
  onOpen: (path: string) => void
}): JSX.Element {
  const [open, setOpen] = useState(depth < 1)
  const containsActive =
    node.kind === 'directory' &&
    Boolean(activePath) &&
    isAncestorPath(node.path, activePath!)
  const active =
    node.kind === 'file' &&
    Boolean(activePath) &&
    normalizeTreePath(node.path) === normalizeTreePath(activePath!)
  const ref = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (active && reveal) ref.current?.scrollIntoView({ block: 'nearest' })
  }, [active, reveal, activePath])

  if (node.kind === 'directory') {
    const expanded = open || containsActive
    return (
      <div>
        <button
          type="button"
          onClick={() => setOpen((value) => !value)}
          className={cn(
            'flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-[13px] hover:bg-surface-2/60',
            containsActive ? 'text-text-primary' : 'text-text-secondary'
          )}
          style={{ paddingLeft: 6 + depth * 14 }}
        >
          <Icon
            name="chevron-down"
            className={cn(
              'size-4 shrink-0 text-text-muted transition-transform',
              !expanded && '-rotate-90'
            )}
          />
          <span className="truncate">{node.name}</span>
        </button>
        {expanded
          ? (node.children ?? []).map((child) => (
              <TreeNode
                key={child.path}
                node={child}
                depth={depth + 1}
                activePath={activePath}
                reveal={reveal}
                onOpen={onOpen}
              />
            ))
          : null}
      </div>
    )
  }
  return (
    <button
      ref={ref}
      type="button"
      onClick={() => onOpen(node.path)}
      aria-current={active ? 'page' : undefined}
      title={node.path}
      className={cn(
        'flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-[13px] hover:bg-surface-2/60',
        active
          ? 'bg-primary/15 text-primary'
          : 'text-text-secondary hover:text-text-primary'
      )}
      style={{ paddingLeft: 6 + depth * 14 + 16 }}
    >
      <Icon
        name="file"
        className={cn('size-4 shrink-0', active ? 'text-primary' : 'text-text-muted')}
      />
      <span className="truncate">{node.name}</span>
    </button>
  )
}

/** 文件树面板；内联与抽屉共用。 */
function FileTreePanel({
  tree,
  rootPath,
  activePath,
  reveal,
  onOpen,
  onClose
}: {
  tree: CodeFileNode[]
  rootPath: string | null
  activePath: string | null
  reveal: boolean
  onOpen: (path: string) => void
  onClose: () => void
}): JSX.Element {
  return (
    <>
      <div className="flex h-9 shrink-0 items-center justify-between border-b border-border px-2">
        <span className="font-mono text-xs uppercase tracking-wider text-text-muted">
          文件
        </span>
        <button
          type="button"
          onClick={onClose}
          className="flex size-6 items-center justify-center rounded text-text-muted hover:bg-surface-2"
          aria-label="收起文件树"
          title="收起文件树"
        >
          <Icon name="close" className="size-4" />
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto py-1">
        {rootPath ? (
          tree.length > 0 ? (
            tree.map((node) => (
              <TreeNode
                key={node.path}
                node={node}
                depth={0}
                activePath={activePath}
                reveal={reveal}
                onOpen={onOpen}
              />
            ))
          ) : (
            <p className="px-2 py-3 text-[12px] text-text-muted">目录为空或读取失败。</p>
          )
        ) : (
          <p className="px-2 py-3 text-[12px] leading-relaxed text-text-muted">
            选择一个项目目录后，可浏览与编辑文件；AI 改动会先展示 Diff。
          </p>
        )}
      </div>
    </>
  )
}

/** 统一 Diff 预览。 */
function ProposalDiff({ file }: { file: GeneratedFile }): JSX.Element {
  const activeId = useWorkspaceStore((state) => state.codeActiveId)
  const [ops, setOps] = useState<DiffOp[] | null>(null)

  useEffect(() => {
    let cancelled = false
    const load = async (): Promise<void> => {
      let original = ''
      if (activeId) {
        try {
          const existing = await window.api.code.read({
            workspaceId: activeId,
            path: file.path
          })
          original = existing.content
        } catch {
          original = ''
        }
      }
      if (!cancelled) setOps(diffLines(original, file.content))
    }
    void load()
    return () => {
      cancelled = true
    }
  }, [activeId, file])

  if (!ops) return <p className="px-3 py-2 text-[11px] text-text-muted">读取原文件…</p>
  return (
    <div className="max-h-72 overflow-auto rounded border border-border bg-[#181818] font-mono text-[11px] leading-relaxed">
      {ops.map((op, index) => (
        <div
          key={`${index}-${op.type}`}
          className={cn(
            'whitespace-pre-wrap break-all px-2 py-0.5',
            op.type === 'insert'
              ? 'bg-success/10 text-success'
              : op.type === 'delete'
                ? 'bg-danger/10 text-danger'
                : 'text-text-muted'
          )}
        >
          <span className="mr-2 select-none opacity-50">
            {op.type === 'insert' ? '+' : op.type === 'delete' ? '-' : ' '}
          </span>
          {op.line || ' '}
        </div>
      ))}
    </div>
  )
}

function ProposalPanel({ narrow = false }: { narrow?: boolean }): JSX.Element | null {
  const proposal = useWorkspaceStore((state) => state.proposal)
  const proposalSource = useWorkspaceStore((state) => state.proposalSource)
  const applyFile = useWorkspaceStore((state) => state.applyProposalFile)
  const applyAll = useWorkspaceStore((state) => state.applyAllProposalFiles)
  const clear = useWorkspaceStore((state) => state.clearProposal)
  const [active, setActive] = useState(0)

  if (!proposal || proposal.files.length === 0) return null
  const file = proposal.files[Math.min(active, proposal.files.length - 1)]!
  return (
    <div className="absolute inset-0 z-20 flex flex-col bg-void/95 p-3 backdrop-blur">
      <div className="flex items-center gap-2">
        <Icon name="code" className="size-4 text-primary" />
        <span className="text-xs text-text-primary">
          {proposalSource === 'chat'
            ? '代码助手 · 审查 Diff'
            : '设计稿转代码 · 审查 Diff'}
        </span>
        <button
          type="button"
          onClick={clear}
          className="ml-auto text-[11px] text-text-muted hover:text-text-secondary"
        >
          关闭
        </button>
      </div>
      <div className={cn('mt-2 flex min-h-0 flex-1 gap-2', narrow ? 'flex-col' : 'flex-row')}>
        <div
          className={cn(
            'space-y-1',
            narrow
              ? 'flex max-h-16 shrink-0 flex-row gap-1 overflow-x-auto overflow-y-hidden pb-1'
              : 'w-52 shrink-0 overflow-y-auto'
          )}
        >
          {proposal.files.map((item, index) => (
            <button
              key={item.path}
              type="button"
              onClick={() => setActive(index)}
              className={cn(
                'truncate rounded px-2 py-1 text-left font-mono text-[11px]',
                narrow ? 'max-w-[180px] shrink-0' : 'block w-full',
                index === active
                  ? 'bg-primary/15 text-primary'
                  : 'text-text-secondary hover:bg-surface-2/60'
              )}
            >
              {item.path}
            </button>
          ))}
          <button
            type="button"
            onClick={() => void applyFile(file.path)}
            className={cn(
              'rounded bg-primary/20 px-2 py-1 text-[11px] text-primary',
              narrow ? 'shrink-0' : 'mt-2 w-full'
            )}
          >
            应用 {file.path}
          </button>
          <button
            type="button"
            onClick={() => void applyAll()}
            className={cn(
              'rounded border border-primary/30 px-2 py-1 text-[11px] text-primary hover:bg-primary/10',
              narrow ? 'shrink-0' : 'mt-1 w-full'
            )}
          >
            全部应用（{proposal.files.length}）
          </button>
          {!narrow ? (
            <p className="px-1 pt-1 text-[10px] leading-relaxed text-text-muted">
              AI 不会直接落盘：可单独应用，或依次写入全部文件。
            </p>
          ) : null}
        </div>
        <div className="min-h-0 flex-1">
          <ProposalDiff file={file} />
        </div>
      </div>
    </div>
  )
}

function ResultOverlay(): JSX.Element | null {
  const preview = useWorkspaceStore((state) => state.preview)
  const comparison = useWorkspaceStore((state) => state.comparison)
  const setState = useWorkspaceStore.setState
  if (!preview && !comparison) return null
  return (
    <div className="absolute inset-0 z-20 flex flex-col bg-void/95 backdrop-blur">
      <div className="flex shrink-0 items-center gap-2 px-3 py-2">
        <Icon name="image" className="size-4 text-primary" />
        <span className="text-xs text-text-primary">
          {comparison ? '设计 vs 实现' : '代码预览'}
        </span>
        <button
          type="button"
          onClick={() => setState({ preview: null, comparison: null })}
          className="ml-auto text-[11px] text-text-muted hover:text-text-secondary"
        >
          关闭
        </button>
      </div>
      {/* 浅色舞台：截图通常只有 1280×800，深色遮罩会在下方露出暗边。 */}
      <div className="min-h-0 flex-1 overflow-y-auto bg-white p-3">
        {comparison ? (
          <div className="space-y-2">
            <p className="whitespace-pre-wrap rounded border border-border bg-surface-1/60 p-2.5 text-[11px] leading-relaxed text-text-secondary">
              {comparison.text}
            </p>
            <div className="grid grid-cols-2 gap-2">
              <figure>
                <img
                  src={comparison.design}
                  alt="design"
                  className="w-full rounded border border-border bg-white"
                />
                <figcaption className="mt-1 text-[10px] text-text-muted">设计目标</figcaption>
              </figure>
              <figure>
                <img
                  src={comparison.preview}
                  alt="preview"
                  className="w-full rounded border border-border bg-white"
                />
                <figcaption className="mt-1 text-[10px] text-text-muted">代码预览</figcaption>
              </figure>
            </div>
          </div>
        ) : preview ? (
          <img
            src={preview.image}
            alt="preview"
            className="mx-auto block max-h-[70vh] w-full rounded border border-border bg-white object-contain"
          />
        ) : null}
      </div>
    </div>
  )
}

function TerminalPanel(): JSX.Element {
  const terminal = useWorkspaceStore((state) => state.terminal)
  const runCommand = useWorkspaceStore((state) => state.runCommand)
  const cancelRun = useWorkspaceStore((state) => state.cancelRun)
  const [command, setCommand] = useState('')
  // 默认折叠：矮窗口/150% 缩放时不会挤掉编辑器。
  const [open, setOpen] = useState(false)
  return (
    <div
      className={cn(
        'flex shrink-0 flex-col border-t border-border bg-[#181818]',
        open ? 'h-40' : 'h-8'
      )}
    >
      <div className="flex h-8 shrink-0 items-center gap-2 px-2">
        <Icon name="terminal" className="size-3 text-text-muted" />
        <span className="min-w-0 truncate font-mono text-[10px] uppercase tracking-wider text-text-muted">
          终端（⚠ 不在沙箱内运行）
        </span>
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {open ? (
            <button
              type="button"
              onClick={() =>
                useWorkspaceStore.setState({ terminal: { ...terminal, lines: [] } })
              }
              className="rounded px-1 text-[10px] text-text-muted hover:text-text-secondary"
            >
              清空
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => setOpen((value) => !value)}
            className="flex size-5 items-center justify-center rounded text-text-muted hover:bg-surface-2"
            aria-label={open ? '折叠终端' : '展开终端'}
            title={open ? '折叠终端' : '展开终端'}
          >
            <Icon
              name={open ? 'chevron-down' : 'chevron-up'}
              className="size-3.5"
            />
          </button>
        </div>
      </div>
      {open ? (
        <>
          <div className="min-h-0 flex-1 overflow-y-auto px-2 py-1.5 font-mono text-[11px] leading-relaxed text-text-secondary">
            {terminal.lines.map((line, index) => (
              <div key={index} className="whitespace-pre-wrap break-all">
                {line}
              </div>
            ))}
          </div>
          <div className="flex items-center gap-1.5 border-t border-border px-2 py-1.5">
            <span className="font-mono text-[11px] text-text-muted">$</span>
            <input
              value={command}
              onChange={(event) => setCommand(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && command.trim() && !terminal.running) {
                  event.preventDefault()
                  const next = command.trim()
                  setCommand('')
                  void runCommand(next)
                }
              }}
              placeholder="例如 npm run build（执行前会弹出确认）"
              spellCheck={false}
              className="min-w-0 flex-1 rounded border border-border bg-field px-1.5 py-1 font-mono text-[11px] text-text-primary focus:border-primary focus:outline-none"
            />
            {terminal.running ? (
              <button
                type="button"
                onClick={() => void cancelRun()}
                className="rounded bg-danger/15 px-2 py-1 text-[10px] text-danger"
              >
                停止
              </button>
            ) : null}
          </div>
        </>
      ) : null}
    </div>
  )
}

/** 代码面板。 */
export function CodePane({ visible = true }: { visible?: boolean } = {}): JSX.Element {
  const rootPath = useWorkspaceStore((state) => state.rootPath)
  const tree = useWorkspaceStore((state) => state.tree)
  const tabs = useWorkspaceStore((state) => state.tabs)
  const activeFile = useWorkspaceStore((state) => state.activeFile)
  const pickRoot = useWorkspaceStore((state) => state.pickRoot)
  const loadTree = useWorkspaceStore((state) => state.loadTree)
  const openFile = useWorkspaceStore((state) => state.openFile)
  const closeTab = useWorkspaceStore((state) => state.closeTab)
  const setActiveFile = useWorkspaceStore((state) => state.setActiveFile)
  const updateDraft = useWorkspaceStore((state) => state.updateDraft)
  const saveFile = useWorkspaceStore((state) => state.saveFile)
  const generateCode = useWorkspaceStore((state) => state.generateCode)
  const previewCode = useWorkspaceStore((state) => state.previewCode)
  const compareCode = useWorkspaceStore((state) => state.compareCode)
  const [instructions, setInstructions] = useState('')
  const [showGenerate, setShowGenerate] = useState(false)
  // 默认展开；没有根目录时下面仍会隐藏。
  const [treeOpen, setTreeOpen] = useState(true)
  const [treeWidth, setTreeWidth] = useState<number | null>(() =>
    layoutMemory.getCodeTree()
  )
  const [width, setWidth] = useState(0)
  const rootRef = useRef<HTMLDivElement>(null)
  const treeDragRef = useRef<{ startX: number; base: number } | null>(null)

  useEffect(() => {
    const node = rootRef.current
    if (!node) return
    const observer = new ResizeObserver((entries) => {
      setWidth(entries[0]?.contentRect.width ?? 0)
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  // 文件树抽屉支持 Escape 关闭。
  useEffect(() => {
    if (!treeOpen) return
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setTreeOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [treeOpen])

  const activeTab = useMemo(
    () => tabs.find((tab) => tab.path === activeFile) ?? null,
    [tabs, activeFile]
  )
  const narrow = width > 0 && width < 520
  // 尚未测量时先按内联处理，避免开屏先闪一下抽屉。
  const inlineTree = width === 0 || width >= 340
  const defaultTreeWidth = width >= 560 ? 188 : 144
  const treeMax = Math.max(120, width - 240)
  const treePaneWidth = clamp(treeWidth ?? defaultTreeWidth, 120, treeMax)
  const drawerWidth = clamp(treeWidth ?? 208, 180, 280)
  const showTree = Boolean(rootPath) && treeOpen

  const startTreeResize = (event: PointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return
    event.preventDefault()
    ;(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId)
    treeDragRef.current = { startX: event.clientX, base: treePaneWidth }
  }
  const moveTreeResize = (event: PointerEvent<HTMLDivElement>): void => {
    const drag = treeDragRef.current
    if (!drag) return
    const next = clamp(
      drag.base + (event.clientX - drag.startX),
      120,
      treeMax
    )
    setTreeWidth(next)
    layoutMemory.setCodeTree(next)
  }
  const endTreeResize = (): void => {
    treeDragRef.current = null
  }

  return (
    <div ref={rootRef} className="relative flex h-full min-h-0 flex-col overflow-hidden">
      <div className="flex shrink-0 flex-wrap items-center gap-1 border-b border-border px-2 py-1.5">
        <Icon name="code" className="size-4 text-primary" />
        <button
          type="button"
          onClick={() => setTreeOpen((value) => !value)}
          disabled={!rootPath}
          title="文件树"
          aria-label="文件树"
          className={cn(
            'flex size-7 items-center justify-center rounded disabled:opacity-40',
            treeOpen
              ? 'bg-primary/15 text-primary'
              : 'text-text-muted hover:bg-surface-2'
          )}
        >
          <Icon name="folder" className="size-4" />
        </button>
        <span className="max-w-[180px] truncate font-mono text-[13px] text-text-secondary">
          {rootPath ?? '未选择代码目录'}
        </span>
        <button
          type="button"
          onClick={() => void pickRoot()}
          className="h-7 rounded px-2 text-[12px] text-text-secondary hover:bg-surface-2 hover:text-text-primary"
        >
          {rootPath ? '更换' : '选择目录'}
        </button>
        {rootPath ? (
          <button
            type="button"
            onClick={() => void loadTree()}
            className="h-7 rounded px-2 text-[12px] text-text-secondary hover:bg-surface-2 hover:text-text-primary"
          >
            刷新
          </button>
        ) : null}
        <div className="ml-auto flex items-center gap-1">
          <button
            type="button"
            onClick={() => setShowGenerate((value) => !value)}
            className="h-7 rounded bg-primary/15 px-2 text-[12px] text-primary"
          >
            从画布生成
          </button>
          <button
            type="button"
            disabled={!activeFile}
            onClick={() => activeFile && void previewCode(activeFile)}
            className="h-7 rounded px-2 text-[12px] text-text-secondary hover:bg-surface-2 disabled:opacity-40"
          >
            预览
          </button>
          <button
            type="button"
            disabled={!activeFile}
            onClick={() => activeFile && void compareCode(activeFile)}
            className="h-7 rounded px-2 text-[12px] text-text-secondary hover:bg-surface-2 disabled:opacity-40"
          >
            对比设计
          </button>
        </div>
      </div>

      {showGenerate ? (
        <div className="shrink-0 border-b border-border bg-surface-1/50 p-2">
          <textarea
            value={instructions}
            onChange={(event) => setInstructions(event.target.value)}
            rows={2}
            placeholder="额外要求（可选），例如：用 Tailwind、拆成 React 组件"
            className="w-full resize-none rounded border border-border bg-field px-2 py-1 text-[11px] text-text-primary focus:border-primary focus:outline-none"
          />
          <div className="mt-1 flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setShowGenerate(false)}
              className="rounded px-2 py-1 text-[11px] text-text-muted hover:bg-surface-2"
            >
              取消
            </button>
            <button
              type="button"
              onClick={() => {
                setShowGenerate(false)
                void generateCode(instructions)
              }}
              className="rounded bg-primary/20 px-2 py-1 text-[11px] text-primary"
            >
              生成并审查 Diff
            </button>
          </div>
        </div>
      ) : null}

      <div className="relative flex min-h-0 flex-1">
        {inlineTree && showTree ? (
          <>
            <aside
              className="h-full min-h-0 shrink-0 overflow-hidden bg-surface-0/30"
              style={{ width: treePaneWidth }}
            >
              <div className="flex h-full min-h-0 flex-col">
                <FileTreePanel
                  tree={tree}
                  rootPath={rootPath}
                  activePath={activeFile}
                  reveal={showTree}
                  onOpen={(path) => void openFile(path)}
                  onClose={() => setTreeOpen(false)}
                />
              </div>
            </aside>
            <div
              className="group relative w-1.5 shrink-0 cursor-col-resize"
              onPointerDown={startTreeResize}
              onPointerMove={moveTreeResize}
              onPointerUp={endTreeResize}
              onPointerCancel={endTreeResize}
              role="separator"
              aria-label="调整文件树宽度"
            >
              <span className="absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-border group-hover:bg-primary/60" />
            </div>
          </>
        ) : null}

        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex shrink-0 items-center border-b border-border">
            <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto px-1 py-1">
              {tabs.length === 0 ? (
                <span className="px-2 text-[13px] text-text-muted">没有打开的文件</span>
              ) : (
                tabs.map((tab) => (
                  <div
                    key={tab.path}
                    className={cn(
                      'flex shrink-0 items-center gap-1 rounded px-2.5 py-1.5 text-[12px]',
                      tab.path === activeFile
                        ? 'bg-surface-2 text-text-primary'
                        : 'text-text-muted hover:bg-surface-2/60'
                    )}
                  >
                    <button
                      type="button"
                      onClick={() => setActiveFile(tab.path)}
                      className="max-w-[180px] truncate"
                      title={tab.path}
                    >
                      {tab.name}
                      {tab.dirty ? ' •' : ''}
                    </button>
                    <button
                      type="button"
                      onClick={() => closeTab(tab.path)}
                      className="text-text-muted hover:text-danger"
                      aria-label={`关闭 ${tab.name}`}
                    >
                      ×
                    </button>
                  </div>
                ))
              )}
            </div>
            {activeTab?.dirty ? (
              <button
                type="button"
                onClick={() => void saveFile()}
                className="mx-1 h-7 shrink-0 rounded bg-primary/20 px-2 text-[12px] text-primary"
              >
                保存 ⌘S
              </button>
            ) : null}
          </div>

          <div className="min-h-0 flex-1">
            {activeTab ? (
              <Suspense
                fallback={<p className="p-3 text-xs text-text-muted">加载编辑器…</p>}
              >
                <CodeEditor
                  path={activeTab.path}
                  value={activeTab.content}
                  onChange={updateDraft}
                  onSave={() => void saveFile()}
                  visible={visible}
                />
              </Suspense>
            ) : (
              <div className="flex h-full items-center justify-center px-3 text-center text-xs text-text-muted">
                {rootPath ? '从文件树选择文件开始编辑' : '选择代码目录后开始编辑'}
              </div>
            )}
          </div>

          <TerminalPanel />
        </div>

        {!inlineTree && showTree ? (
          <aside
            className="absolute left-0 top-0 z-20 flex h-full flex-col border-r border-border bg-surface-1 shadow-xl"
            style={{ width: drawerWidth }}
          >
            <FileTreePanel
              tree={tree}
              rootPath={rootPath}
              activePath={activeFile}
              reveal={showTree}
              onOpen={(path) => void openFile(path)}
              onClose={() => setTreeOpen(false)}
            />
          </aside>
        ) : null}
      </div>

      <ProposalPanel narrow={narrow} />
      <ResultOverlay />
    </div>
  )
}
