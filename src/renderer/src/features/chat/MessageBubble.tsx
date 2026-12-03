/**
 * 单条已落库消息的气泡：角色/时间、附件、生成信息、推理过程、
 * 正文、错误恢复入口、token 用量与助手操作条。
 */
import type { JSX } from 'react'
import type { AttachmentMeta } from '@shared/domain/attachment'
import type { Message, MessageFeedback } from '@shared/domain/message'
import { cn, formatBytes, formatTime } from '../../lib/format'
import { Button } from '../../components/ui/Button'
import { Icon } from '../../components/ui/Icon'
import { MediaAttachment } from './MediaAttachment'
import { MessageActions } from './MessageActions'
import { MessageContent } from './MessageContent'

/** 消息气泡属性。 */
interface MessageBubbleProps {
  /** 要展示的消息。 */
  message: Message
  /** 重试失败消息。 */
  onRetry?: (message: Message) => void
  /** 供应商拒绝了模型 ID，需要给出可用替代项。 */
  modelError?: boolean
  /** 与错误信息匹配的候选模型 ID。 */
  modelSuggestions?: string[]
  /** 重试进行中时禁用按钮。 */
  retryDisabled?: boolean
  /** 切换模型后重试。 */
  onRetryWithModel?: (message: Message, modelId: string) => void
  /** 是否允许刷新该回复。 */
  canRegenerate?: boolean
  /** 刷新不可用时的提示。 */
  regenerateHint?: string
  /** 重新生成回调。 */
  onRegenerate?: (message: Message) => void
  /** 点赞/点踩回调。 */
  onFeedback?: (message: Message, feedback: MessageFeedback) => void
}

/** 消息气泡。 */
export function MessageBubble({
  message,
  onRetry,
  modelError = false,
  modelSuggestions = [],
  retryDisabled = false,
  onRetryWithModel,
  canRegenerate = false,
  regenerateHint,
  onRegenerate,
  onFeedback
}: MessageBubbleProps): JSX.Element {
  const isUser = message.role === 'user'

  return (
    <article className="animate-rise-in">
      <div
        className={cn(
          'rounded-xl px-4 py-3.5',
          isUser
            ? 'border-l-2 border-accent/60 bg-surface-2/55'
            : 'border border-border bg-surface-1/70'
        )}
      >
        <div className="mb-2 flex items-center gap-2 font-mono text-[10px] uppercase tracking-[0.16em]">
          <span className={isUser ? 'text-accent-text' : 'text-primary'}>
            {isUser ? '你' : 'WeiAgent'}
          </span>
          <span className="text-text-muted">{formatTime(message.createdAt)}</span>
          {message.status === 'cancelled' ? (
            <span className="rounded border border-border-strong px-1.5 py-px text-[9px] tracking-normal text-text-muted">
              已停止
            </span>
          ) : null}
        </div>

        {/* 附件 */}
        {message.attachments.length > 0 ? (
          <AttachmentRow attachments={message.attachments} />
        ) : null}

        {/* 生成任务的类型/模型/参数标签 */}
        {!isUser && message.generation ? (
          <div className="mb-3 flex flex-wrap items-center gap-1.5 font-mono text-[9px] text-text-muted">
            <span className="rounded border border-primary/25 bg-primary/10 px-1.5 py-px uppercase tracking-wider text-primary">
              {message.generation.kind === 'image' ? '图片生成' : '视频生成'}
            </span>
            <span>{message.generation.model}</span>
            {message.generation.size ? <span>· {message.generation.size}</span> : null}
            {message.generation.durationSeconds ? (
              <span>· {message.generation.durationSeconds}s</span>
            ) : null}
          </div>
        ) : null}

        {/* 推理过程：默认折叠，避免长思考挤占正文 */}
        {message.reasoning ? (
          <details className="group/reasoning mb-3">
            <summary className="flex cursor-pointer list-none items-center gap-1.5 text-[11px] text-text-muted transition-colors hover:text-text-secondary [&::-webkit-details-marker]:hidden">
              <Icon name="sparkle" className="size-3.5 text-accent-text" />
              推理过程
              <span className="text-text-muted group-open/reasoning:hidden">展开</span>
            </summary>
            <div className="mt-2 max-h-64 overflow-y-auto whitespace-pre-wrap break-words border-l border-accent/25 pl-3 font-mono text-[11px] leading-relaxed text-text-secondary">
              {message.reasoning}
            </div>
          </details>
        ) : null}

        {/* 正文；无正文时按取消/空响应给出占位说明 */}
        {message.content ? (
          <MessageContent content={message.content} renderCode={!isUser} />
        ) : message.status === 'cancelled' ? (
          <p className="text-xs text-text-muted">已停止生成</p>
        ) : !message.error && message.attachments.length === 0 ? (
          <p className="text-xs text-text-muted">（空响应）</p>
        ) : null}

        {/* 错误与恢复入口 */}
        {message.error ? (
          <div className="mt-3 rounded-lg border border-danger/30 bg-danger/[0.08] p-3">
            <div className="flex items-start gap-2 text-xs leading-relaxed text-danger">
              <Icon name="alert" className="mt-0.5 size-3.5 shrink-0" />
              <p className="flex-1">{message.error.message}</p>
            </div>
            {modelError && modelSuggestions.length > 0 ? (
              <div className="mt-2.5 flex flex-wrap items-center gap-1.5 border-t border-danger/20 pt-2.5">
                <span className="text-[10px] leading-none text-danger">
                  当前模型 ID 不可用，改用：
                </span>
                {modelSuggestions.map((modelId) => (
                  <Button
                    key={modelId}
                    size="sm"
                    variant="ghost"
                    disabled={retryDisabled}
                    className="h-7 px-2 font-mono text-[10px]"
                    onClick={() => onRetryWithModel?.(message, modelId)}
                  >
                    {modelId}
                  </Button>
                ))}
              </div>
            ) : modelError ? (
              <p className="mt-2 text-[10px] leading-relaxed text-danger">
                请修改对话顶栏的模型 ID 后重试。
              </p>
            ) : null}
            {(message.error.retryable !== false ||
              (modelError && modelSuggestions.length === 0)) &&
            onRetry ? (
              <div className="mt-2.5 flex justify-end">
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={retryDisabled}
                  onClick={() => onRetry(message)}
                >
                  <Icon name="refresh" className="size-3.5" />
                  重试
                </Button>
              </div>
            ) : null}
          </div>
        ) : null}

        {/* token 用量 */}
        {message.usage ? (
          <div className="mt-2.5 text-right font-mono text-[10px] text-text-muted">
            ↑ {message.usage.inputTokens.toLocaleString()} · ↓{' '}
            {message.usage.outputTokens.toLocaleString()} tokens
          </div>
        ) : null}

        {/* 操作条：生成消息只展示附件，不提供刷新/朗读 */}
        {!isUser && !message.generation && message.status !== 'streaming' ? (
          <MessageActions
            message={message}
            canRegenerate={canRegenerate}
            regenerateHint={regenerateHint}
            onRegenerate={() => onRegenerate?.(message)}
            onFeedback={(feedback) => onFeedback?.(message, feedback)}
          />
        ) : null}
      </div>
    </article>
  )
}

/**
 * 消息附件行：图片/视频交给 MediaAttachment 渲染，文档等显示为文件卡。
 */
function AttachmentRow({ attachments }: { attachments: AttachmentMeta[] }): JSX.Element {
  return (
    <div className="mb-3 flex flex-wrap gap-2">
      {attachments.map((attachment) =>
        attachment.kind === 'image' || attachment.kind === 'video' ? (
          <MediaAttachment key={attachment.id} attachment={attachment} />
        ) : (
          <div
            key={attachment.id}
            className="flex max-w-[240px] items-center gap-2 rounded-lg border border-border-strong bg-surface-0/60 px-2.5 py-1.5"
          >
            <Icon name="file" className="size-4 shrink-0 text-primary" />
            <div className="min-w-0">
              <p className="truncate text-[11px] text-text-secondary">{attachment.name}</p>
              <p className="font-mono text-[9px] text-text-muted">{formatBytes(attachment.size)}</p>
              {attachment.warning ? (
                <p className="mt-0.5 text-[9px] leading-snug text-warning">
                  {attachment.warning}
                </p>
              ) : null}
            </div>
          </div>
        )
      )}
    </div>
  )
}
