/**
 * 左侧边栏：品牌区、新建会话、会话列表与底部导航。
 *
 * 会话数据来自 chat store；重命名与删除都采用就地交互（双击改名、
 * 二次点击确认删除），避免额外的模态框。
 */
import { useEffect, useState, type JSX } from 'react'
import { cn, formatRelative, truncate } from '../lib/format'
import { useMediaQuery } from '../lib/use-media-query'
import { useAppStore, type View } from '../store/app.store'
import { useChatStore } from '../store/chat.store'
import { Button } from './ui/Button'
import { Icon, type IconName } from './ui/Icon'
import { StatusLed } from './ui/StatusLed'

/** 侧车状态的中文短标签。 */
const STATUS_LABEL = {
  ready: '服务就绪',
  starting: '连接中',
  error: '服务异常',
  stopped: '已停止'
} as const

/** 底部导航项；图标名限定为 IconName，避免拼写错误。 */
const NAV: ReadonlyArray<{ view: View; icon: IconName; label: string }> = [
  { view: 'chat', icon: 'chat', label: '对话' },
  { view: 'workspace', icon: 'workspace', label: '工作台' },
  { view: 'skills', icon: 'sparkle', label: '技能' },
  { view: 'providers', icon: 'server', label: '供应商' },
  { view: 'settings', icon: 'sliders', label: '设置' }
]

/** 侧边栏组件。 */
export function Sidebar(): JSX.Element {
  const conversations = useChatStore((state) => state.conversations)
  const activeId = useChatStore((state) => state.activeId)
  const view = useAppStore((state) => state.view)
  const status = useAppStore((state) => state.status)
  /** 正在重命名的会话 ID；null 表示没有编辑中的项。 */
  const [editingId, setEditingId] = useState<string | null>(null)
  /** 重命名输入框的草稿值。 */
  const [titleDraft, setTitleDraft] = useState('')
  /** 已点击一次删除、等待二次确认的会话 ID。 */
  const [confirmId, setConfirmId] = useState<string | null>(null)
  /** 窄窗口下用户是否临时展开了侧栏（宽窗口始终展开）。 */
  const [railExpanded, setRailExpanded] = useState(false)
  const isWide = useMediaQuery('(min-width: 1024px)')
  const chatView = view === 'chat'
  // 会话栏属于对话视图；工作台/技能/供应商/设置只保留窄导航栏。
  const expanded = chatView && (isWide || railExpanded)

  // 删除确认 3 秒后自动取消，避免误触后一直停留在危险状态。
  useEffect(() => {
    if (!confirmId) return
    const timer = setTimeout(() => setConfirmId(null), 3000)
    return () => clearTimeout(timer)
  }, [confirmId])

  // 窗口缩回窄屏时自动收起；宽屏始终展开。
  useEffect(() => {
    if (!isWide) setRailExpanded(false)
  }, [isWide])

  // 收起后不再展示重命名/删除操作，清空相关临时状态。
  useEffect(() => {
    if (expanded) return
    setEditingId(null)
    setConfirmId(null)
  }, [expanded])

  /** 打开会话并切回对话视图；编辑中忽略点击，避免丢失输入。 */
  const openConversation = (id: string): void => {
    if (editingId) return
    void useChatStore.getState().selectConversation(id)
    useAppStore.getState().setView('chat')
    setConfirmId(null)
  }

  /** 进入重命名编辑态。 */
  const startRename = (id: string, title: string): void => {
    setEditingId(id)
    setTitleDraft(title)
    setConfirmId(null)
  }

  /** 提交重命名；空白标题视为放弃修改。 */
  const commitRename = (id: string): void => {
    const title = titleDraft.trim()
    setEditingId(null)
    if (title) void useChatStore.getState().renameConversation(id, title)
  }

  /** 第一次点击进入确认态，第二次才真正删除。 */
  const handleDelete = (id: string): void => {
    if (confirmId !== id) {
      setConfirmId(id)
      return
    }
    setConfirmId(null)
    void useChatStore.getState().deleteConversation(id)
  }

  /** 新建会话并切回对话视图。 */
  const startNewConversation = (): void => {
    void useChatStore.getState().createConversation()
    useAppStore.getState().setView('chat')
  }

  return (
    <aside
      id="sidebar-panel"
      className={cn(
        'glass-panel flex shrink-0 flex-col overflow-hidden rounded-none border-y-0 border-l-0 border-r border-border bg-surface-0/95 transition-[width] duration-200',
        expanded ? 'w-[284px]' : 'w-[68px]'
      )}
    >
      {/* 品牌区 */}
      <div
        className={cn(
          'flex items-center gap-3 pb-4 pt-5',
          expanded ? 'px-4' : 'justify-center px-2'
        )}
      >
        <div className="relative flex size-9 shrink-0 items-center justify-center rounded-xl border border-primary/25 bg-surface-1/80">
          <span className="font-mono text-base font-medium text-cyan neon-text">W</span>
        </div>
        {expanded ? (
          <div className="min-w-0">
            <h1 className="font-mono text-[12px] tracking-[0.3em] text-text-primary">
              WEIAGENT
            </h1>
            <p className="mt-0.5 font-mono text-[9px] tracking-[0.18em] text-text-muted">
              LOCAL AGENT RUNTIME
            </p>
          </div>
        ) : null}
      </div>

      {chatView && !isWide ? (
        <button
          type="button"
          onClick={() => setRailExpanded((value) => !value)}
          aria-expanded={expanded}
          aria-controls="sidebar-panel"
          title={expanded ? '收起侧栏' : '展开侧栏'}
          className="mx-3 mb-2 flex items-center justify-center gap-1 rounded-lg border border-border bg-surface-1/70 p-1.5 text-text-muted transition-colors hover:bg-surface-2 hover:text-text-secondary"
        >
          <Icon
            name="chevron-down"
            className={cn(
              'size-3.5 transition-transform',
              expanded ? 'rotate-90' : '-rotate-90'
            )}
          />
          {expanded ? <span className="text-[10px]">收起</span> : null}
        </button>
      ) : null}

      {chatView ? (
        <div className={cn(expanded ? 'px-3' : 'px-2')}>
          {expanded ? (
            <Button variant="primary" className="w-full" onClick={startNewConversation}>
              <Icon name="plus" className="size-4" />
              新对话
            </Button>
          ) : (
            <button
              type="button"
              title="新对话"
              aria-label="新对话"
              onClick={startNewConversation}
              className="mx-auto flex size-10 items-center justify-center rounded-lg border border-primary/30 bg-primary/15 text-primary transition-colors hover:bg-primary/25"
            >
              <Icon name="plus" className="size-4" />
            </button>
          )}
        </div>
      ) : null}

      {chatView && expanded ? (
        <div className="mt-5 flex items-center justify-between px-4 pb-2">
          <span className="font-mono text-[10px] uppercase tracking-[0.22em] text-text-muted">
            会话
          </span>
          <span className="font-mono text-[10px] text-text-muted">{conversations.length}</span>
        </div>
      ) : null}

      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        {chatView ? (
          conversations.length === 0 ? (
          expanded ? (
            <p className="px-2 py-6 text-center text-xs leading-relaxed text-text-muted">
              还没有会话
              <br />
              点击上方「新对话」开始
            </p>
          ) : (
            <p className="py-4 text-center text-[9px] text-text-muted">暂无</p>
          )
        ) : !expanded ? (
          <ul className="space-y-1">
            {conversations.map((conversation) => {
              const isActive = conversation.id === activeId && view === 'chat'
              const initial =
                Array.from(conversation.title.trim())[0]?.toUpperCase() ?? '#'
              return (
                <li key={conversation.id}>
                  <button
                    type="button"
                    onClick={() => openConversation(conversation.id)}
                    title={conversation.title}
                    aria-label={conversation.title}
                    aria-current={isActive ? 'page' : undefined}
                    className={cn(
                      'mx-auto flex size-10 items-center justify-center rounded-lg border text-[13px] transition-colors',
                      isActive
                        ? 'border-primary/30 bg-primary/10 text-primary'
                        : 'border-transparent text-text-muted hover:bg-surface-2/70 hover:text-text-secondary'
                    )}
                  >
                    {initial}
                  </button>
                </li>
              )
            })}
          </ul>
        ) : (
          <ul className="space-y-1">
            {conversations.map((conversation) => {
              const isActive = conversation.id === activeId && view === 'chat'
              const isEditing = conversation.id === editingId
              const isConfirming = conversation.id === confirmId
              return (
                <li key={conversation.id} className="group relative">
                  {/* 整行可点击；键盘 Enter/空格等同于点击 */}
                  <div
                    role="button"
                    tabIndex={0}
                    onClick={() => openConversation(conversation.id)}
                    onDoubleClick={() => startRename(conversation.id, conversation.title)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault()
                        openConversation(conversation.id)
                      }
                    }}
                    className={cn(
                      'relative w-full cursor-pointer rounded-lg border px-3 py-2.5 text-left transition-colors',
                      isActive
                        ? 'border-primary/25 bg-primary/10'
                        : 'border-transparent hover:border-border hover:bg-surface-2/60'
                    )}
                  >
                    {/* 选中项左侧的高亮竖条 */}
                    {isActive ? (
                      <span className="absolute left-0 top-2 h-[calc(100%-16px)] w-[2px] rounded-full bg-primary/80" />
                    ) : null}
                    {isEditing ? (
                      // 编辑态：失焦或回车提交，Esc 取消。
                      <input
                        autoFocus
                        value={titleDraft}
                        onChange={(event) => setTitleDraft(event.target.value)}
                        onClick={(event) => event.stopPropagation()}
                        onBlur={() => commitRename(conversation.id)}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter') {
                            event.preventDefault()
                            commitRename(conversation.id)
                          } else if (event.key === 'Escape') {
                            setEditingId(null)
                          }
                        }}
                        maxLength={120}
                        className="w-full rounded border border-primary/40 bg-field px-1.5 py-0.5 text-[13px] text-text-primary outline-none"
                      />
                    ) : (
                      <>
                        <p className="truncate pr-10 text-[13px] text-text-primary">
                          {conversation.title}
                        </p>
                        <p className="mt-0.5 flex items-center gap-1.5 truncate font-mono text-[10px] text-text-muted">
                          <span className="truncate">{truncate(conversation.model, 24)}</span>
                          <span className="text-text-muted">·</span>
                          <span className="shrink-0">{formatRelative(conversation.updatedAt)}</span>
                        </p>
                      </>
                    )}
                  </div>

                  {/* 悬停/聚焦时出现的操作按钮 */}
                  {!isEditing ? (
                    <div
                      className={cn(
                        'absolute right-1.5 top-1/2 flex -translate-y-1/2 items-center gap-0.5 rounded-md bg-surface-1/90 px-0.5 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100',
                        isConfirming && 'opacity-100'
                      )}
                    >
                      <button
                        type="button"
                        title="重命名"
                        aria-label="重命名会话"
                        onClick={(event) => {
                          event.stopPropagation()
                          startRename(conversation.id, conversation.title)
                        }}
                        className="rounded p-1 text-text-muted hover:text-primary"
                      >
                        <Icon name="pencil" className="size-3.5" />
                      </button>
                      <button
                        type="button"
                        title={isConfirming ? '再次点击确认删除' : '删除会话'}
                        aria-label={isConfirming ? '确认删除会话' : '删除会话'}
                        onClick={(event) => {
                          event.stopPropagation()
                          handleDelete(conversation.id)
                        }}
                        className={cn(
                          'rounded p-1 transition-colors',
                          isConfirming
                            ? 'bg-danger/20 text-danger'
                            : 'text-text-muted hover:text-danger'
                        )}
                      >
                        <Icon name={isConfirming ? 'check' : 'trash'} className="size-3.5" />
                      </button>
                    </div>
                  ) : null}
                </li>
              )
            })}
          </ul>
        )
        ) : null}
      </div>

      {/* 底部：状态、版本与主导航 */}
      <div className={cn('border-t border-border', expanded ? 'p-3' : 'p-2')}>
        <div
          className={cn(
            'mb-2 flex items-center px-1',
            expanded ? 'justify-between' : 'justify-center'
          )}
        >
          <StatusLed
            status={status.status}
            label={expanded ? STATUS_LABEL[status.status] : undefined}
          />
          {expanded ? (
            <span className="font-mono text-[10px] text-text-muted">v0.1.0</span>
          ) : null}
        </div>
        <nav className={cn('flex gap-1', !expanded && 'flex-col')}>
          {NAV.map((item) => (
            <button
              key={item.view}
              type="button"
              title={expanded ? undefined : item.label}
              aria-label={item.label}
              aria-current={view === item.view ? 'page' : undefined}
              onClick={() => useAppStore.getState().setView(item.view)}
              className={cn(
                'flex items-center justify-center rounded-lg border border-transparent transition-colors',
                expanded
                  ? 'flex-1 flex-col gap-1 py-2 text-[10px]'
                  : 'mx-auto size-10',
                view === item.view
                  ? 'border-primary/20 bg-primary/10 text-primary'
                  : 'text-text-muted hover:bg-surface-2/70 hover:text-text-secondary'
              )}
            >
              <Icon name={item.icon} className="size-4" />
              {expanded ? item.label : null}
            </button>
          ))}
        </nav>
      </div>
    </aside>
  )
}
