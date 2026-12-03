/**
 * 工作台内的轻量对话面板。
 *
 * 不复用 ChatView（它假设整页高度并全局聚焦 textarea）；消息渲染复用
 * MessageContent，流状态来自独立的 workspace store。
 */
import {
  useEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type JSX
} from 'react'
import { useWorkspaceStore } from '../../store/workspace.store'
import { useAppStore } from '../../store/app.store'
import {
  attachmentKindSupported,
  providerSupportsClientTools,
  unknownCapabilityWarning,
  unsupportedAttachmentKinds
} from '@shared/lib/capabilities'
import { resolveVisionTarget } from '@shared/lib/vision-target'
import type { AttachmentKind } from '@shared/domain/attachment'
import type { WorkspaceMode } from '@shared/domain/workspace'
import { AttachmentChip } from '../chat/AttachmentChip'
import { MessageContent } from '../chat/MessageContent'
import { SkillBar } from '../chat/SkillBar'
import { Icon } from '../../components/ui/Icon'
import { cn } from '../../lib/format'

const MODES: Array<{ value: WorkspaceMode; label: string; hint: string }> = [
  { value: 'plan', label: 'plan', hint: '只输出计划，不改动画布' },
  { value: 'auto', label: 'auto', hint: '直接调用画布工具执行' }
]

/** 视觉识别状态的中文来源名。 */
function visionScopeLabel(scope: 'reference' | 'canvas' | 'attachment'): string {
  return scope === 'reference'
    ? '参考图'
    : scope === 'attachment'
      ? '上传图片'
      : '画布图片'
}

/** 对话面板。 */
export function WorkspaceChatPane(): JSX.Element {
  const messages = useWorkspaceStore((state) => state.messages)
  const stream = useWorkspaceStore((state) => state.stream)
  const pending = useWorkspaceStore((state) => state.pending)
  const undoCount = useWorkspaceStore((state) => state.undo.length)
  const record = useWorkspaceStore((state) => state.record)
  const send = useWorkspaceStore((state) => state.send)
  const cancel = useWorkspaceStore((state) => state.cancel)
  const undoDoc = useWorkspaceStore((state) => state.undoDoc)
  const setMode = useWorkspaceStore((state) => state.setMode)
  const setSkills = useWorkspaceStore((state) => state.setSkills)
  const executePlan = useWorkspaceStore((state) => state.executePlan)
  const executedPlans = useWorkspaceStore((state) => state.executedPlans)
  const referenceAsset = useWorkspaceStore((state) => state.referenceAsset)
  const pickReference = useWorkspaceStore((state) => state.pickReference)
  const clearReference = useWorkspaceStore((state) => state.clearReference)
  const tray = useWorkspaceStore((state) => state.tray)
  const pickAttachments = useWorkspaceStore((state) => state.pickAttachments)
  const pasteAttachments = useWorkspaceStore((state) => state.pasteAttachments)
  const removeAttachment = useWorkspaceStore((state) => state.removeAttachment)
  const visionStatuses = useWorkspaceStore((state) => state.visionStatuses)
  const clearVisionStatus = useWorkspaceStore((state) => state.clearVisionStatus)
  const providers = useAppStore((state) => state.providers)
  const settings = useAppStore((state) => state.settings)
  const setView = useAppStore((state) => state.setView)
  const [draft, setDraft] = useState('')
  const scrollRef = useRef<HTMLDivElement>(null)

  const mode: WorkspaceMode = record?.mode ?? 'auto'
  const providerId = record?.providerId ?? settings.defaultProviderId
  const provider = providers.find((item) => item.id === providerId)
  const toolBlocked =
    mode === 'auto' &&
    provider !== undefined &&
    !providerSupportsClientTools(provider.adapter)
  // 与服务端共用同一套解析规则，避免预检与真实行为漂移。
  const visionResolution = resolveVisionTarget(providers, settings, {
    providerId: record?.providerId ?? settings.defaultProviderId ?? '',
    model: record?.model ?? settings.defaultModel ?? ''
  })
  const visionAvailable = Boolean(visionResolution.target)
  const failedVision =
    [
      visionStatuses.reference,
      visionStatuses.canvas,
      visionStatuses.attachment
    ].find(
      (item) =>
        item && (item.status === 'unavailable' || item.status === 'failed')
    ) ?? null
  const activeVision =
    failedVision ??
    visionStatuses.reference ??
    visionStatuses.canvas ??
    visionStatuses.attachment ??
    null
  const model = provider?.models.find(
    (item) => item.id === (record?.model ?? settings.defaultModel ?? '')
  )
  const unsupported = unsupportedAttachmentKinds(tray, model?.capabilities, {
    imageFallback: visionAvailable
  })
  const lastPlanId = [...messages]
    .reverse()
    .find((message) => message.role === 'assistant' && message.mode === 'plan')?.id

  useEffect(() => {
    const node = scrollRef.current
    if (node) node.scrollTop = node.scrollHeight
  }, [messages, stream?.content, stream?.tools.length, stream?.status])

  const canSend = draft.trim().length > 0 || tray.length > 0 || Boolean(referenceAsset)

  const submit = (): void => {
    if (!canSend || pending) return
    const content = draft.trim()
    // 能力不足时保留草稿，让 store 弹出统一错误提示。
    if (unsupported.length === 0) setDraft('')
    void send(content)
  }

  /** 粘贴处理：优先取 files，部分平台只提供 items，因此再兜底遍历一次。 */
  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>): void => {
    const files = Array.from(event.clipboardData.files)
    if (files.length === 0) {
      for (const item of Array.from(event.clipboardData.items)) {
        if (item.kind !== 'file') continue
        const file = item.getAsFile()
        if (file) files.push(file)
      }
    }
    if (files.length === 0) return
    event.preventDefault()
    void pasteAttachments(files)
  }

  /** 附件小卡上的能力提示。 */
  const chipWarning = (kind: AttachmentKind): string | undefined => {
    if (
      !attachmentKindSupported(kind, model?.capabilities, {
        imageFallback: visionAvailable
      })
    ) {
      return '当前模型不支持图片输入'
    }
    return unknownCapabilityWarning(kind, model?.capabilities) ?? undefined
  }

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-1.5">
        <span className="font-mono text-[10px] uppercase tracking-wider text-text-muted">模式</span>
        <div className="flex rounded border border-border p-0.5 text-[11px]">
          {MODES.map((item) => (
            <button
              key={item.value}
              type="button"
              title={item.hint}
              disabled={pending}
              onClick={() => void setMode(item.value)}
              className={cn(
                'rounded px-1.5 py-0.5 transition-colors disabled:opacity-50',
                mode === item.value
                  ? 'bg-primary/20 text-primary'
                  : 'text-text-muted hover:text-text-secondary'
              )}
            >
              {item.label}
            </button>
          ))}
        </div>
        {undoCount > 0 && !pending ? (
          <button
            type="button"
            onClick={undoDoc}
            className="ml-auto flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] text-text-muted hover:bg-surface-2 hover:text-text-secondary"
          >
            <Icon name="undo" className="size-3" />
            撤销本次 AI 修改
          </button>
        ) : null}
      </div>

      {failedVision ||
      activeVision?.status === 'analyzing' ||
      (activeVision?.status === 'ok' &&
        activeVision.providerId &&
        activeVision.model) ? (
        <div className="shrink-0 space-y-2 px-3 pt-2">
          {failedVision ? (
            <div className="rounded-lg border border-danger/30 bg-danger/[0.08] px-2.5 py-2 text-[10px] leading-relaxed text-danger">
              <div className="flex items-start justify-between gap-2">
                <span>
                  {visionScopeLabel(failedVision.scope)}未识别：
                  {failedVision.message ?? '未找到可用视觉模型'}
                </span>
                <button
                  type="button"
                  onClick={clearVisionStatus}
                  aria-label="关闭识别提示"
                  className="shrink-0 text-danger/70 hover:text-danger"
                >
                  ×
                </button>
              </div>
              <div className="mt-1 flex gap-3">
                <button
                  type="button"
                  onClick={() => setView('settings')}
                  className="underline underline-offset-2"
                >
                  去设置
                </button>
                <button
                  type="button"
                  onClick={() => setView('providers')}
                  className="underline underline-offset-2"
                >
                  去供应商
                </button>
              </div>
            </div>
          ) : null}

          {!failedVision && activeVision?.status === 'analyzing' ? (
            <p className="rounded-lg border border-border bg-surface-0/60 px-2.5 py-1.5 text-[10px] text-text-muted">
              正在识别{visionScopeLabel(activeVision.scope)}…
            </p>
          ) : null}

          {!failedVision &&
          activeVision?.status === 'ok' &&
          activeVision.providerId &&
          activeVision.model ? (
            <p className="px-1 text-[9px] text-text-muted">
              已{activeVision.source === 'auto' ? '自动' : ''}使用{' '}
              {activeVision.providerId} / {activeVision.model} 识别图片
              {activeVision.message ? `；${activeVision.message}` : ''}
            </p>
          ) : null}
        </div>
      ) : null}

      <div ref={scrollRef} className="min-h-0 flex-1 space-y-3 overflow-y-auto px-3 py-3">
        {toolBlocked ? (
          <div className="rounded-lg border border-accent/30 bg-accent/[0.06] px-2.5 py-2 text-[10px] leading-relaxed text-text-secondary">
            当前模型适配器不支持工具调用，auto 模式可能直接报错。
            <button
              type="button"
              onClick={() => void setMode('plan')}
              className="ml-1 text-accent-text underline-offset-2 hover:underline"
            >
              切换到 plan 模式
            </button>
          </div>
        ) : null}

        {messages.length === 0 && !stream ? (
          <div className="rounded-xl border border-dashed border-border px-3 py-6 text-center text-[11px] leading-relaxed text-text-muted">
            {mode === 'plan'
              ? '描述你想要的画面，例如「做一个深色科技风的发布会海报，标题是 WeiAgent」。plan 模式只输出计划与 design-spec，不会改动画布；确认后可一键执行。'
              : '描述你想要的画面，例如「做一个深色科技风的发布会海报，标题是 WeiAgent」。AI 会直接调用画布工具，而不是只给文字建议。'}
          </div>
        ) : null}

        {messages.map((message) => (
          <article key={message.id} className="space-y-1.5">
            <div className="flex items-center gap-2 font-mono text-[10px] uppercase tracking-wider">
              <span className={message.role === 'user' ? 'text-accent-text' : 'text-primary'}>
                {message.role === 'user' ? '你' : 'WeiAgent'}
              </span>
              {message.mode === 'plan' ? (
                <span className="rounded border border-accent/30 px-1 py-px text-accent-text">
                  plan
                </span>
              ) : null}
            </div>
            {message.role === 'user' ? (
              <div className="space-y-1.5 rounded-lg border border-border bg-surface-1/60 px-2.5 py-2">
                {message.referenceAssetId ? (
                  <img
                    src={`weiagent-media://media/${message.referenceAssetId}`}
                    alt="参考图"
                    className="max-h-32 rounded border border-border object-contain"
                  />
                ) : null}
                {message.attachmentIds && message.attachmentIds.length > 0 ? (
                  <div className="flex flex-wrap gap-1.5">
                    {message.attachmentIds.map((id) => (
                      <img
                        key={id}
                        src={`weiagent-media://media/${id}`}
                        alt="图片附件"
                        className="size-16 rounded border border-border object-cover"
                      />
                    ))}
                  </div>
                ) : null}
                <p className="whitespace-pre-wrap break-words text-[11px] leading-relaxed text-text-secondary">
                  {message.content}
                </p>
              </div>
            ) : (
              <div className="rounded-lg border border-border bg-surface-1/50 px-2.5 py-2">
                {message.content ? (
                  <MessageContent content={message.content} renderCode />
                ) : (
                  <p className="text-[11px] text-text-muted">
                    {message.mode === 'plan' ? '模型没有返回计划内容' : '本轮没有产生文字回复'}
                  </p>
                )}
                {message.mode === 'plan' && message.id === lastPlanId ? (
                  <button
                    type="button"
                    disabled={pending || executedPlans.includes(message.id)}
                    onClick={() => void executePlan(message.id)}
                    className="mt-2 flex items-center gap-1 rounded border border-primary/30 bg-primary/10 px-2 py-1 text-[11px] text-primary disabled:opacity-40"
                  >
                    <Icon name="play" className="size-3.5" />
                    {executedPlans.includes(message.id) ? '计划已执行' : '执行计划'}
                  </button>
                ) : null}
                {message.tools && message.tools.length > 0 ? (
                  <div className="mt-2 flex flex-wrap gap-1">
                    {message.tools.map((tool, index) => (
                      <span
                        key={`${tool.callId ?? tool.name}-${index}`}
                        title={tool.error ?? undefined}
                        className={cn(
                          'rounded border px-1.5 py-0.5 font-mono text-[10px]',
                          tool.status === 'failed'
                            ? 'border-danger/30 text-danger'
                            : 'border-border text-text-muted'
                        )}
                      >
                        {tool.status === 'failed'
                          ? tool.error ?? tool.summary ?? tool.name
                          : tool.summary ?? tool.name}
                      </span>
                    ))}
                  </div>
                ) : null}
              </div>
            )}
          </article>
        ))}

        {stream ? (
          <article className="space-y-1.5">
            <div className="flex items-center gap-2 font-mono text-[10px] uppercase tracking-wider">
              <span className="text-primary">WeiAgent</span>
              <span className="inline-flex items-center gap-1 text-cyan/80">
                <span className="size-1.5 animate-pulse rounded-full bg-cyan" />
                {stream.status === 'tools'
                  ? '执行画布工具'
                  : stream.status === 'self-check'
                    ? '视觉自检'
                    : stream.status === 'planning'
                      ? '制定计划'
                      : '思考中'}
              </span>
              {stream.statusMessage ? (
                <span className="truncate text-text-muted">{stream.statusMessage}</span>
              ) : null}
            </div>
            {stream.reasoning ? (
              <p className="max-h-32 overflow-y-auto whitespace-pre-wrap rounded border-l border-accent/25 pl-2.5 font-mono text-[12px] leading-relaxed text-text-secondary">
                {stream.reasoning}
              </p>
            ) : null}
            {stream.content ? (
              <div className="rounded-lg border border-border bg-surface-1/50 px-2.5 py-2">
                <MessageContent content={stream.content} streaming renderCode />
              </div>
            ) : null}
            {stream.tools.length > 0 ? (
              <div className="flex flex-wrap gap-1">
                {stream.tools.map((tool, index) => (
                  <span
                    key={`${tool.callId ?? tool.name}-${index}`}
                    title={tool.error ?? undefined}
                    className={cn(
                      'rounded border px-1.5 py-0.5 font-mono text-[10px]',
                      tool.status === 'failed'
                        ? 'border-danger/30 text-danger'
                        : tool.status === 'running'
                          ? 'border-cyan/30 text-cyan'
                          : 'border-border text-text-muted'
                    )}
                  >
                    {tool.status === 'running' ? '执行中 · ' : ''}
                    {tool.status === 'failed'
                      ? tool.error ?? tool.summary ?? tool.name
                      : tool.summary ?? tool.name}
                  </span>
                ))}
              </div>
            ) : null}
            {stream.error ? (
              <p className="rounded border border-danger/30 bg-danger/[0.08] px-2 py-1.5 text-[10px] text-danger">
                {stream.error}
              </p>
            ) : null}
          </article>
        ) : null}
      </div>

      <div className="shrink-0 border-t border-border bg-surface-0/60 p-2">
        {record ? (
          <SkillBar
            skillIds={record.skillIds}
            pending={pending}
            onChange={(ids) => setSkills(ids)}
          />
        ) : null}
        {referenceAsset && !visionAvailable && providers.length > 0 ? (
          <div className="mb-1.5 rounded border border-warning/25 bg-warning/[0.07] px-2 py-1.5 text-[10px] leading-relaxed text-warning">
            {visionResolution.message ?? '参考图识别需要支持视觉的模型。'}
            <button
              type="button"
              onClick={() => setView('settings')}
              className="ml-1 underline underline-offset-2"
            >
              去设置
            </button>
            <button
              type="button"
              onClick={() => setView('providers')}
              className="ml-2 underline underline-offset-2"
            >
              去供应商
            </button>
          </div>
        ) : null}

        {unsupported.length > 0 ? (
          <div className="mb-1.5 rounded border border-danger/30 bg-danger/[0.08] px-2 py-1.5 text-[10px] leading-relaxed text-danger">
            当前模型不支持图片输入，发送会被拦截。请切换支持视觉的模型，或在设置中配置「图片识别工具」。
            <button
              type="button"
              onClick={() => setView('settings')}
              className="ml-1 underline underline-offset-2"
            >
              去设置
            </button>
            <button
              type="button"
              onClick={() => setView('providers')}
              className="ml-2 underline underline-offset-2"
            >
              去供应商
            </button>
          </div>
        ) : null}

        {referenceAsset ? (
          <div className="mb-1.5 flex items-center gap-2 rounded border border-border bg-surface-1/60 p-1.5">
            <img
              src={referenceAsset.uri}
              alt="参考图"
              className="size-10 rounded border border-border object-cover"
            />
            <span className="min-w-0 flex-1 truncate text-[10px] text-text-muted">
              {referenceAsset.name ?? '参考图'} · 会识别图片内容并按此图生成
            </span>
            <button
              type="button"
              onClick={clearReference}
              disabled={pending}
              aria-label="移除参考图"
              className="text-text-muted hover:text-danger disabled:opacity-40"
            >
              ×
            </button>
          </div>
        ) : null}
        {tray.length > 0 ? (
          <div className="mb-1.5 flex flex-wrap gap-1.5">
            {tray.map((attachment) => (
              <AttachmentChip
                key={attachment.id}
                attachment={attachment}
                warning={chipWarning(attachment.kind)}
                onRemove={() => removeAttachment(attachment.id)}
              />
            ))}
          </div>
        ) : null}
        <textarea
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onPaste={onPaste}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault()
              submit()
            }
          }}
          rows={3}
          disabled={pending}
          placeholder={
            pending
              ? mode === 'plan'
                ? '正在制定计划…'
                : 'AI 正在修改画布…'
              : mode === 'plan'
                ? '描述需求，plan 模式只输出计划不改画布；Enter 发送'
                : '描述要生成或修改的内容；Enter 发送，Shift+Enter 换行'
          }
          className="w-full resize-none rounded-lg border border-border bg-field px-3 py-2.5 text-[14px] leading-relaxed text-text-primary placeholder:text-text-muted focus:border-primary focus:outline-none disabled:opacity-60"
        />
        <div className="mt-1.5 flex items-center gap-2">
          <button
            type="button"
            title="选择参考图（PNG/JPG）"
            aria-label="选择参考图"
            disabled={pending}
            onClick={() => void pickReference()}
            className="flex items-center gap-1 rounded border border-border px-1.5 py-1 text-[11px] text-text-muted hover:bg-surface-2 hover:text-text-secondary disabled:opacity-40"
          >
            <Icon name="image" className="size-3" />
            参考图
          </button>
          <button
            type="button"
            title="添加图片（可多选，也支持粘贴）"
            aria-label="添加图片"
            disabled={pending}
            onClick={() => void pickAttachments()}
            className="flex items-center gap-1 rounded border border-border px-1.5 py-1 text-[11px] text-text-muted hover:bg-surface-2 hover:text-text-secondary disabled:opacity-40"
          >
            <Icon name="plus" className="size-3" />
            图片
          </button>
          <div className="ml-auto flex items-center gap-2">
            {pending ? (
              <button
                type="button"
                onClick={() => void cancel()}
                className="flex items-center gap-1 rounded bg-danger/15 px-2 py-1 text-[11px] text-danger"
              >
                <Icon name="stop" className="size-3" />
                停止
              </button>
            ) : (
              <button
                type="button"
                onClick={submit}
                disabled={!canSend}
                className="flex items-center gap-1 rounded bg-primary/20 px-2.5 py-1 text-[11px] text-primary disabled:opacity-40"
              >
                <Icon name="send" className="size-3" />
                发送
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
