/**
 * 对话主视图：顶部会话信息与模型选择、中间消息列表、底部输入区。
 *
 * 数据全部来自 chat store 与 app store；本地只维护滚动锚定状态
 * （用户向上翻看时不再强制滚到底部）。
 */
import { useEffect, useRef, type JSX } from 'react'
import { capabilityLabel } from '@shared/lib/capabilities'
import { isModelError, newerModelFor, suggestModelIds } from '@shared/lib/model'
import { useAppStore } from '../../store/app.store'
import { useChatStore } from '../../store/chat.store'
import { useSpeechStore } from '../../store/speech.store'
import { Button } from '../../components/ui/Button'
import { Composer } from './Composer'
import { EmptyState } from './EmptyState'
import { GenerationProgress } from './GenerationProgress'
import { MessageBubble } from './MessageBubble'
import { ModelPicker } from './ModelPicker'
import { StreamingMessage } from './StreamingMessage'

/** 对话主视图组件。 */
export function ChatView(): JSX.Element {
  const conversations = useChatStore((state) => state.conversations)
  const activeId = useChatStore((state) => state.activeId)
  const messages = useChatStore((state) => state.messages)
  const stream = useChatStore((state) => state.stream)
  const generation = useChatStore((state) => state.generation)
  const pending = useChatStore((state) => state.pending)
  const loading = useChatStore((state) => state.loadingMessages)
  const providers = useAppStore((state) => state.providers)
  const settings = useAppStore((state) => state.settings)
  const setView = useAppStore((state) => state.setView)
  const setDraft = useChatStore((state) => state.setDraft)
  const setModel = useChatStore((state) => state.setModel)
  const scrollRef = useRef<HTMLDivElement>(null)
  /** 是否保持贴底：用户翻上去后暂停自动滚动。 */
  const stickRef = useRef(true)

  const conversation = conversations.find((item) => item.id === activeId) ?? null
  const provider = providers.find((item) => item.id === conversation?.providerId)
  const liveStream =
    stream && conversation && stream.conversationId === conversation.id ? stream : null
  const activeGeneration =
    generation && conversation && generation.conversationId === conversation.id
      ? generation
      : null
  const selectedModel = provider?.models.find((item) => item.id === conversation?.model)
  /** 同供应商存在可安全升级的更新版本时，提供一键切换入口。 */
  const newerModel =
    provider && conversation ? newerModelFor(provider, conversation.model) : null
  const capabilityChips = (selectedModel?.capabilities ?? [])
    .filter((capability) => capability !== 'text')
    .map((capability) => capabilityLabel(capability))
    .filter((label): label is string => Boolean(label))
    .slice(0, 4)
  // 只有最后一条失败的助手消息可操作；更早的错误已被后续回复取代。
  const lastAssistant = [...messages].reverse().find((message) => message.role === 'assistant')
  const lastMessage = messages[messages.length - 1]
  const canRegenerate =
    !pending && lastMessage?.role === 'assistant' && lastMessage.id === lastAssistant?.id
  const regenerateHint = pending ? '正在生成回复' : '只能刷新最后一条回复'
  /** 是否已有可用供应商（有密钥且有模型，或默认模型已配置）。 */
  const hasProviders = providers.some(
    (item) =>
      item.hasKey &&
      (item.models.length > 0 ||
        (item.id === settings.defaultProviderId && Boolean(settings.defaultModel)))
  )

  /** 把消息区滚动到底部。 */
  const scrollToBottom = (behavior: ScrollBehavior = 'auto'): void => {
    const element = scrollRef.current
    if (!element) return
    element.scrollTo({ top: element.scrollHeight, behavior })
  }

  // 切换会话后重新贴底。
  useEffect(() => {
    stickRef.current = true
    scrollToBottom()
  }, [activeId])

  // 同一时刻只朗读一条回复；离开会话时立即停止，避免串读。
  useEffect(() => {
    useSpeechStore.getState().stop()
    return () => useSpeechStore.getState().stop()
  }, [activeId])

  // 内容增长时仅在“贴底”状态下跟随滚动。
  useEffect(() => {
    if (stickRef.current) scrollToBottom()
  }, [
    messages,
    liveStream?.content,
    liveStream?.reasoning,
    liveStream?.toolRuns.length,
    liveStream?.vision?.completed,
    activeGeneration?.progress,
    loading
  ])

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* 顶部：会话标题、供应商/模型与能力标签，右侧模型选择器 */}
      <header className="flex min-h-16 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2 @md:px-6">
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-sm font-medium text-text-primary">
            {conversation?.title ?? '新对话'}
          </h2>
          <p className="mt-0.5 flex items-center gap-1.5 truncate font-mono text-[10px] text-text-muted">
            <span className="truncate">{provider?.label ?? '未选择供应商'}</span>
            <span className="text-text-muted">·</span>
            <span className="truncate" title={conversation?.model}>
              {selectedModel?.label ?? conversation?.model ?? '未选择模型'}
            </span>
            {newerModel && provider && conversation ? (
              <button
                type="button"
                disabled={pending}
                onClick={() => void setModel(provider.id, newerModel.id, conversation.id)}
                title={`切换到 ${newerModel.label ?? newerModel.id}`}
                className="ml-1 hidden shrink-0 items-center rounded border border-cyan/30 bg-cyan/[0.08] px-1.5 py-px text-[8px] tracking-normal text-cyan transition-colors hover:bg-cyan/20 disabled:opacity-50 @2xl:inline-flex"
              >
                有更新版本 · {newerModel.label ?? newerModel.id}
              </button>
            ) : null}
            {capabilityChips.length > 0 ? (
              <span className="ml-1 hidden shrink-0 items-center gap-1 @2xl:flex">
                {capabilityChips.map((label) => (
                  <span
                    key={label}
                    className="rounded border border-primary/20 bg-primary/[0.08] px-1 py-px text-[8px] tracking-normal text-primary"
                  >
                    {label}
                  </span>
                ))}
              </span>
            ) : null}
          </p>
        </div>

        {conversation ? (
          <ModelPicker conversation={conversation} />
        ) : (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => void useChatStore.getState().createConversation()}
          >
            新建对话
          </Button>
        )}
      </header>

      {/* 消息滚动区；距底部超过 120px 即视为用户主动上翻 */}
      <div
        ref={scrollRef}
        onScroll={(event) => {
          const element = event.currentTarget
          const distance = element.scrollHeight - element.scrollTop - element.clientHeight
          stickRef.current = distance < 120
        }}
        className="min-h-0 flex-1 overflow-y-auto"
      >
        <div className="mx-auto min-h-full w-full max-w-3xl px-3 py-5 @md:px-6 @md:py-8">
          {loading ? (
            <LoadingMessages />
          ) : messages.length === 0 && !liveStream && !activeGeneration ? (
            <EmptyState
              hasProviders={hasProviders}
              onConfigure={() => setView('providers')}
              onSuggestion={(text) => {
                setDraft(text)
                document.querySelector<HTMLTextAreaElement>('textarea')?.focus()
              }}
            />
          ) : (
            <div className="space-y-6">
              {/* 已落库的消息 */}
              {messages.map((message) => {
                const modelError =
                  message.id === lastAssistant?.id && isModelError(message.error)
                return (
                  <MessageBubble
                    key={message.id}
                    message={message}
                    onRetry={(item) =>
                      void (item.generation
                        ? useChatStore.getState().retryGeneration(item)
                        : useChatStore.getState().retry(item))
                    }
                    modelError={modelError}
                    modelSuggestions={
                      modelError
                        ? suggestModelIds(conversation?.model ?? '', provider?.models ?? [], {
                            limit: 3,
                            errorText: message.error?.message ?? ''
                          })
                        : []
                    }
                    retryDisabled={pending}
                    onRetryWithModel={(item, modelId) =>
                      void useChatStore.getState().retryWithModel(item, modelId)
                    }
                    canRegenerate={
                      canRegenerate &&
                      !message.generation &&
                      message.id === lastMessage?.id
                    }
                    regenerateHint={regenerateHint}
                    onRegenerate={(item) => void useChatStore.getState().regenerate(item)}
                    onFeedback={(item, feedback) =>
                      void useChatStore.getState().setFeedback(item, feedback)
                    }
                  />
                )
              })}
              {/* 正在流式输出的回复与生成进度（均未落库为终态） */}
              {liveStream ? <StreamingMessage stream={liveStream} /> : null}
              {activeGeneration ? (
                <GenerationProgress
                  generation={activeGeneration}
                  onCancel={() => void useChatStore.getState().cancelGeneration()}
                />
              ) : null}
            </div>
          )}
        </div>
      </div>

      <Composer />
    </div>
  )
}

/** 消息加载中的骨架屏（固定 3 行，避免布局跳动）。 */
function LoadingMessages(): JSX.Element {
  return (
    <div className="space-y-6">
      {[0, 1, 2].map((index) => (
        <div
          key={index}
          className="rounded-xl border border-border bg-surface-1/50 px-4 py-4"
        >
          <div className="mb-3 h-2 w-20 animate-pulse rounded bg-surface-2" />
          <div className="space-y-2">
            <div className="h-2.5 w-full animate-pulse rounded bg-surface-2/80" />
            <div className="h-2.5 w-4/5 animate-pulse rounded bg-surface-2/60" />
          </div>
        </div>
      ))}
    </div>
  )
}
