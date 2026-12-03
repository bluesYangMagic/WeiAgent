/**
 * 代码助手面板。
 *
 * 与左侧画布对话完全独立：独立历史、独立流、只读代码目录并提交 Diff 提案。
 */
import { useEffect, useRef, useState, type JSX } from 'react'
import { providerSupportsClientTools } from '@shared/lib/capabilities'
import type { WorkspaceMessage, WorkspaceMode } from '@shared/domain/workspace'
import { useWorkspaceStore } from '../../store/workspace.store'
import { useAppStore } from '../../store/app.store'
import { MessageContent } from '../chat/MessageContent'
import { Icon } from '../../components/ui/Icon'
import { cn } from '../../lib/format'

const EXAMPLES = [
  '读取 src/App.tsx，解释它的作用',
  '把按钮改成圆角，提交完整文件',
  '搜索这个项目里的登录逻辑并说明'
]

const CODE_MODES: Array<{ value: WorkspaceMode; label: string; hint: string }> = [
  { value: 'plan', label: 'plan', hint: '只读代码并生成可逐步确认的计划' },
  { value: 'auto', label: 'auto', hint: '直接提交 Diff 改动' }
]

/** 代码助手面板内容；由工作台左侧对话区渲染。 */
export function CodeChatPane(): JSX.Element {
  const messages = useWorkspaceStore((state) => state.codeMessages)
  const stream = useWorkspaceStore((state) => state.codeStream)
  const pending = useWorkspaceStore((state) => state.codePending)
  const activeId = useWorkspaceStore((state) => state.codeActiveId)
  const activeFile = useWorkspaceStore((state) => state.activeFile)
  const rootPath = useWorkspaceStore((state) => state.rootPath)
  const record = useWorkspaceStore((state) => state.codeRecord)
  const sendCode = useWorkspaceStore((state) => state.sendCode)
  const cancelCode = useWorkspaceStore((state) => state.cancelCode)
  const loadCodeMessages = useWorkspaceStore((state) => state.loadCodeMessages)
  const pickRoot = useWorkspaceStore((state) => state.pickRoot)
  const setCodeMode = useWorkspaceStore((state) => state.setCodeMode)
  const codePlanConfirmations = useWorkspaceStore(
    (state) => state.codePlanConfirmations
  )
  const executedCodePlans = useWorkspaceStore(
    (state) => state.executedCodePlans
  )
  const executedCodePlanSteps = useWorkspaceStore(
    (state) => state.executedCodePlanSteps
  )
  const toggleCodePlanStep = useWorkspaceStore(
    (state) => state.toggleCodePlanStep
  )
  const confirmAllCodePlanSteps = useWorkspaceStore(
    (state) => state.confirmAllCodePlanSteps
  )
  const executeCodePlan = useWorkspaceStore((state) => state.executeCodePlan)
  const providers = useAppStore((state) => state.providers)
  const settings = useAppStore((state) => state.settings)
  const [draft, setDraft] = useState('')
  const scrollRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (activeId) void loadCodeMessages()
  }, [activeId, loadCodeMessages])

  useEffect(() => {
    const node = scrollRef.current
    if (node) node.scrollTop = node.scrollHeight
  }, [messages, stream?.content, stream?.tools.length, stream?.status])

  const providerId = record?.providerId ?? settings.defaultProviderId
  const provider = providers.find((item) => item.id === providerId)
  const toolBlocked = provider
    ? !providerSupportsClientTools(provider.adapter)
    : false
  const codeMode: WorkspaceMode = record?.codeMode ?? 'auto'
  const canSend = Boolean(draft.trim()) && !pending && Boolean(rootPath) && !toolBlocked
  const lastCodePlanId = [...messages]
    .reverse()
    .find((message) => message.role === 'assistant' && message.plan)?.id

  const submit = (): void => {
    if (!canSend) return
    const content = draft.trim()
    setDraft('')
    void sendCode(content, activeFile ?? undefined, codeMode)
  }

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-1.5">
        <span className="font-mono text-[10px] uppercase tracking-wider text-text-muted">模式</span>
        <div className="flex rounded border border-border p-0.5 text-[11px]">
          {CODE_MODES.map((item) => (
            <button
              key={item.value}
              type="button"
              title={item.hint}
              disabled={pending}
              onClick={() => void setCodeMode(item.value)}
              className={cn(
                'rounded px-1.5 py-0.5 transition-colors disabled:opacity-50',
                codeMode === item.value
                  ? 'bg-cyan/15 text-cyan'
                  : 'text-text-muted hover:text-text-secondary'
              )}
            >
              {item.label}
            </button>
          ))}
        </div>
      </div>

      <div className="shrink-0 border-b border-border px-3 py-1">
        <p className="truncate font-mono text-[9px] text-text-muted">
          上下文：{activeFile ?? '项目根目录'}
        </p>
      </div>

      {toolBlocked ? (
        <div className="shrink-0 border-b border-warning/20 bg-warning/[0.06] px-3 py-2 text-[10px] leading-relaxed text-warning">
          当前模型适配器不支持工具调用。代码助手需要 OpenAI 或 OpenAI 兼容模型。
        </div>
      ) : null}

      <div ref={scrollRef} className="min-h-0 flex-1 space-y-3 overflow-y-auto px-3 py-3">
        {messages.length === 0 && !stream ? (
          <div className="rounded-xl border border-dashed border-border px-3 py-5 text-center text-[11px] leading-relaxed text-text-muted">
            <p className="mb-2 text-text-secondary">
              {codeMode === 'plan'
                ? '让助手先读取代码并生成可逐步确认的计划；全部确认后再切换到 auto 执行。'
                : '询问项目代码，或让助手提交完整文件的改动。'}
            </p>
            <div className="space-y-1">
              {EXAMPLES.map((example) => (
                <button
                  key={example}
                  type="button"
                  disabled={!rootPath || toolBlocked}
                  onClick={() => setDraft(example)}
                  className="block w-full rounded border border-border/70 px-2 py-1 text-left hover:border-cyan/30 hover:text-text-secondary disabled:opacity-40"
                >
                  {example}
                </button>
              ))}
            </div>
            <p className="mt-2 text-[10px] text-text-muted">
              {codeMode === 'plan'
                ? 'plan 模式只读项目文件，不提交改动。'
                : 'AI 只生成 Diff，应用前不会写入磁盘。'}
            </p>
          </div>
        ) : null}

        {messages.map((message) => (
          <article key={message.id} className="space-y-1.5">
            <div className="flex items-center gap-2 font-mono text-[10px] uppercase tracking-wider">
              <span
                className={
                  message.role === 'user' ? 'text-accent-text' : 'text-cyan'
                }
              >
                {message.role === 'user' ? '你' : '代码助手'}
              </span>
              {message.role === 'assistant' && message.mode === 'plan' ? (
                <span className="rounded border border-cyan/30 px-1 py-px text-cyan">
                  plan
                </span>
              ) : null}
            </div>
            {message.role === 'user' ? (
              <div className="rounded-lg border border-border bg-surface-1/60 px-2.5 py-2">
                <p className="whitespace-pre-wrap break-words text-[11px] leading-relaxed text-text-secondary">
                  {message.content}
                </p>
              </div>
            ) : (
              <div className="rounded-lg border border-border bg-surface-1/50 px-2.5 py-2">
                {message.content ? (
                  <MessageContent content={message.content} renderCode />
                ) : message.plan ? null : (
                  <p className="text-[11px] text-text-muted">本轮没有文字回复</p>
                )}
                {message.plan ? (
                  <CodePlanCard
                    message={message}
                    latest={message.id === lastCodePlanId}
                    confirmations={codePlanConfirmations[message.id] ?? []}
                    executed={executedCodePlans.includes(message.id)}
                    executedSteps={executedCodePlanSteps[message.id] ?? []}
                    pending={pending}
                    onToggleStep={(stepId) =>
                      toggleCodePlanStep(message.id, stepId)
                    }
                    onConfirmAll={() => confirmAllCodePlanSteps(message.id)}
                    onExecute={() => void executeCodePlan(message.id)}
                  />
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
              <span className="text-cyan">代码助手</span>
              <span className="inline-flex items-center gap-1 text-cyan/80">
                <span className="size-1.5 animate-pulse rounded-full bg-cyan" />
                {stream.status === 'tools'
                  ? '执行代码工具'
                  : stream.status === 'planning'
                    ? '制定计划'
                    : '思考中'}
              </span>
              {stream.statusMessage ? (
                <span className="truncate text-text-muted">{stream.statusMessage}</span>
              ) : null}
            </div>
            {stream.reasoning ? (
              <p className="max-h-32 overflow-y-auto whitespace-pre-wrap rounded border-l border-cyan/25 pl-2.5 font-mono text-[12px] leading-relaxed text-text-secondary">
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
        {!rootPath ? (
          <div className="rounded-lg border border-dashed border-border px-3 py-4 text-center">
            <p className="mb-2 text-[11px] text-text-muted">
              代码助手需要访问项目文件，请先选择项目目录。
            </p>
            <button
              type="button"
              onClick={() => void pickRoot()}
              className="rounded bg-cyan/15 px-3 py-1.5 text-[11px] text-cyan"
            >
              选择项目目录
            </button>
          </div>
        ) : (
          <>
            <textarea
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (
                  event.key === 'Enter' &&
                  !event.shiftKey &&
                  !event.nativeEvent.isComposing
                ) {
                  event.preventDefault()
                  submit()
                }
              }}
              rows={3}
              disabled={pending}
              placeholder={
                pending
                  ? '代码助手正在处理…'
                  : toolBlocked
                    ? '当前模型不支持工具调用'
                    : codeMode === 'plan'
                      ? '描述要修改的代码；plan 模式只读项目并生成可确认的计划'
                      : '描述要阅读或修改的代码；Enter 发送，Shift+Enter 换行'
              }
              className="w-full resize-none rounded-lg border border-border bg-field px-3 py-2.5 text-[14px] leading-relaxed text-text-primary placeholder:text-text-muted focus:border-cyan focus:outline-none disabled:opacity-60"
            />
            <div className="mt-1.5 flex items-center justify-between gap-2">
              <span className="text-[10px] text-text-muted">AI 不会直接写盘，需在 Diff 中应用</span>
              {pending ? (
                <button
                  type="button"
                  onClick={() => void cancelCode()}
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
                  className="flex items-center gap-1 rounded bg-cyan/20 px-2.5 py-1 text-[11px] text-cyan disabled:opacity-40"
                >
                  <Icon name="send" className="size-3" />
                  发送
                </button>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  )
}

/** 计划书卡片：摘要、分步确认与执行入口。 */
function CodePlanCard({
  message,
  latest,
  confirmations,
  executed,
  executedSteps,
  pending,
  onToggleStep,
  onConfirmAll,
  onExecute
}: {
  message: WorkspaceMessage
  latest: boolean
  confirmations: string[]
  executed: boolean
  executedSteps: string[]
  pending: boolean
  onToggleStep: (stepId: string) => void
  onConfirmAll: () => void
  onExecute: () => void
}): JSX.Element | null {
  const plan = message.plan
  if (!plan) return null
  const confirmed = new Set(confirmations)
  const executedSet = new Set(executedSteps)
  const confirmedCount = plan.steps.filter((step) =>
    confirmed.has(step.id)
  ).length
  const executedCount = plan.steps.filter((step) =>
    executedSet.has(step.id)
  ).length
  const wholeExecuted =
    executed || (plan.steps.length > 0 && executedCount === plan.steps.length)
  const locked = !latest || wholeExecuted || pending
  const selectedPending = plan.steps.filter(
    (step) => confirmed.has(step.id) && !executedSet.has(step.id)
  )
  const canExecute =
    latest && !wholeExecuted && !pending && selectedPending.length > 0
  return (
    <div className="mt-2 min-w-0 max-w-full rounded-lg border border-cyan/25 bg-cyan/[0.04] p-2.5">
      <div className="flex flex-wrap items-center gap-2">
        <Icon name="layers" className="size-4 shrink-0 text-cyan" />
        <span className="min-w-0 text-[12px] font-medium text-cyan">代码改造计划</span>
        <span className="ml-auto shrink-0 font-mono text-[10px] text-text-muted">
          已确认 {confirmedCount}/{plan.steps.length}
          {executedCount > 0
            ? ` · 已执行 ${executedCount}/${plan.steps.length}`
            : ''}
        </span>
      </div>
      {plan.summary ? (
        <p className="mt-1 break-words text-[11px] leading-relaxed text-text-secondary">
          {plan.summary}
        </p>
      ) : null}
      <div className="mt-1.5 space-y-1.5">
        {plan.steps.map((step, index) => {
          const stepExecuted = executedSet.has(step.id)
          const checked = confirmed.has(step.id) || stepExecuted
          return (
            <div
              key={step.id}
              className={cn(
                'rounded border px-2.5 py-2',
                stepExecuted
                  ? 'border-cyan/25 bg-cyan/[0.04]'
                  : checked
                    ? 'border-cyan/35 bg-cyan/[0.06]'
                    : 'border-border bg-surface-0/40'
              )}
            >
              <div className="flex items-start gap-2">
                <button
                  type="button"
                  disabled={locked || stepExecuted}
                  onClick={() => onToggleStep(step.id)}
                  aria-label={
                    stepExecuted
                      ? '已执行步骤'
                      : checked
                        ? '取消确认'
                        : '确认步骤'
                  }
                  className={cn(
                    'mt-0.5 flex size-4 shrink-0 items-center justify-center rounded border disabled:opacity-50',
                    checked
                      ? 'border-cyan bg-cyan text-void'
                      : 'border-border-strong bg-field'
                  )}
                >
                  {checked ? <Icon name="check" className="size-3" /> : null}
                </button>
                <div className="min-w-0 flex-1">
                  <div className="flex min-w-0 flex-wrap items-center gap-1">
                    <span className="min-w-0 break-words text-[12px] font-medium text-text-primary">
                      {index + 1}. {step.title}
                    </span>
                    {stepExecuted ? (
                      <span className="shrink-0 rounded border border-cyan/30 px-1 text-[9px] text-cyan">
                        已执行
                      </span>
                    ) : null}
                    {step.risk ? (
                      <span
                        className={cn(
                          'shrink-0 rounded border px-1 text-[9px]',
                          step.risk === 'high'
                            ? 'border-danger/40 text-danger'
                            : step.risk === 'medium'
                              ? 'border-warning/40 text-warning'
                              : 'border-border text-text-muted'
                        )}
                      >
                        {step.risk === 'high'
                          ? '高风险'
                          : step.risk === 'medium'
                            ? '中风险'
                            : '低风险'}
                      </span>
                    ) : null}
                  </div>
                  <p className="mt-0.5 break-words text-[11px] leading-relaxed text-text-secondary">
                    {step.description}
                  </p>
                  {step.files.length > 0 ? (
                    <div className="mt-1 flex min-w-0 flex-wrap gap-1">
                      {step.files.map((file) => (
                        <span
                          key={file}
                          title={file}
                          className="max-w-full break-all rounded bg-surface-2/70 px-1 py-px font-mono text-[9px] text-text-muted"
                        >
                          {file}
                        </span>
                      ))}
                    </div>
                  ) : null}
                </div>
              </div>
            </div>
          )
        })}
      </div>
      {plan.steps.length === 0 ? (
        <p className="mt-2 text-[10px] text-text-muted">
          计划没有可确认的步骤。
        </p>
      ) : latest && !wholeExecuted ? (
        <>
          <p className="mt-2 break-words text-[10px] text-text-muted">
            {selectedPending.length === 0
              ? '请至少选择 1 个未执行的步骤再执行。'
              : `本次将执行 ${selectedPending.length} 个已选步骤；未选中的步骤不会执行。${
                  executedCount > 0
                    ? ` 已执行 ${executedCount}/${plan.steps.length}，可继续选择剩余步骤执行。`
                    : ''
                }`}
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={locked}
              onClick={onConfirmAll}
              className="rounded border border-border px-2 py-1 text-[11px] text-text-secondary hover:bg-surface-2 disabled:opacity-40"
            >
              全部确认
            </button>
            <button
              type="button"
              disabled={!canExecute}
              aria-disabled={!canExecute}
              title={
                canExecute ? undefined : '请至少选择一个未执行的步骤'
              }
              onClick={() => {
                if (!canExecute) return
                onExecute()
              }}
              className="ml-auto flex items-center gap-1 rounded bg-cyan/20 px-2.5 py-1 text-[11px] text-cyan disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Icon name="play" className="size-3" />
              确认并切换到 auto 执行
            </button>
          </div>
        </>
      ) : (
        <p className="mt-1.5 text-[10px] text-text-muted">
          {wholeExecuted ? '计划已执行。' : '历史计划（只读）。'}
        </p>
      )}
    </div>
  )
}
