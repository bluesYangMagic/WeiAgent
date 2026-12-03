/**
 * 助手消息底部的操作条：复制、刷新、点赞/点踩、朗读、分享。
 *
 * 所有操作都通过 preload 暴露的 IPC 完成；分享在当前版本是复制分享文案。
 */
import { useEffect, useRef, useState, type JSX } from 'react'
import type { Message, MessageFeedback } from '@shared/domain/message'
import { cn, errorMessage } from '../../lib/format'
import { buildShareText } from '../../lib/message-actions'
import { useAppStore } from '../../store/app.store'
import { speechSupported, useSpeechStore } from '../../store/speech.store'
import { Icon, type IconName } from '../../components/ui/Icon'

/** 消息操作条属性。 */
interface MessageActionsProps {
  /** 目标消息。 */
  message: Message
  /** 是否允许刷新（仅最后一条助手消息）。 */
  canRegenerate: boolean
  /** 刷新不可用时的原因提示。 */
  regenerateHint?: string
  /** 触发重新生成。 */
  onRegenerate: () => void
  /** 点赞/点踩回调（同值再次点击表示取消）。 */
  onFeedback: (feedback: MessageFeedback) => void
}

/** “已复制”图标状态的保持时长。 */
const COPY_FEEDBACK_MS = 1_500

/** 消息操作条。 */
export function MessageActions({
  message,
  canRegenerate,
  regenerateHint,
  onRegenerate,
  onFeedback
}: MessageActionsProps): JSX.Element {
  /** 复制成功后短暂切换为对勾图标。 */
  const [copied, setCopied] = useState(false)
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const speakingId = useSpeechStore((state) => state.speakingId)
  const speak = useSpeechStore((state) => state.speak)
  const hasContent = message.content.trim().length > 0
  const isSpeaking = speakingId === message.id
  const canSpeak = speechSupported()

  // 卸载时清理计时器，避免对已卸载组件调用 setState。
  useEffect(() => {
    return () => {
      if (copyTimer.current !== null) clearTimeout(copyTimer.current)
    }
  }, [])

  /** 短暂显示“已复制”状态。 */
  const flashCopied = (): void => {
    setCopied(true)
    if (copyTimer.current !== null) clearTimeout(copyTimer.current)
    copyTimer.current = setTimeout(() => setCopied(false), COPY_FEEDBACK_MS)
  }

  /** 复制回复正文到系统剪贴板。 */
  const copy = async (): Promise<void> => {
    try {
      await window.api.app.copyText(message.content)
      flashCopied()
      useAppStore.getState().notify('success', '已复制')
    } catch (error) {
      useAppStore.getState().notify('error', errorMessage(error))
    }
  }

  /**
   * 分享：生成带出处的分享文案并复制。
   *
   * 正文为空时 `buildShareText` 返回空串，直接放弃。
   */
  const share = async (): Promise<void> => {
    const text = buildShareText(message.content)
    if (!text) return
    try {
      await window.api.app.copyText(text)
      useAppStore.getState().notify('success', '分享文案已复制')
    } catch (error) {
      useAppStore.getState().notify('error', errorMessage(error))
    }
  }

  return (
    <div className="mt-3 flex flex-wrap items-center gap-0.5 border-t border-border pt-2">
      {/* 复制 */}
      <ActionButton
        icon={copied ? 'check' : 'copy'}
        label="复制"
        title={copied ? '已复制' : '复制回复内容'}
        disabled={!hasContent}
        onClick={() => void copy()}
        active={copied}
        activeClass="text-success"
      />
      {/* 刷新 */}
      <ActionButton
        icon="refresh"
        label="刷新"
        title={canRegenerate ? '重新生成这条回复' : (regenerateHint ?? '只能刷新最后一条回复')}
        disabled={!canRegenerate}
        onClick={onRegenerate}
      />
      {/* 点赞 */}
      <ActionButton
        icon="thumb-up"
        label="喜欢"
        title={message.feedback === 'like' ? '取消喜欢' : '喜欢这条回复'}
        disabled={!hasContent}
        onClick={() => onFeedback('like')}
        active={message.feedback === 'like'}
        activeClass="bg-success/10 text-success"
        pressed={message.feedback === 'like'}
      />
      {/* 点踩 */}
      <ActionButton
        icon="thumb-down"
        label="不喜欢"
        title={message.feedback === 'dislike' ? '取消不喜欢' : '不喜欢这条回复'}
        disabled={!hasContent}
        onClick={() => onFeedback('dislike')}
        active={message.feedback === 'dislike'}
        activeClass="bg-danger/10 text-danger"
        pressed={message.feedback === 'dislike'}
      />
      {/* 朗读 */}
      <ActionButton
        icon="speaker"
        label="朗读"
        title={
          !canSpeak ? '当前环境不支持朗读' : isSpeaking ? '停止朗读' : '朗读这条回复'
        }
        disabled={!hasContent || !canSpeak}
        onClick={() => speak(message.id, message.content)}
        active={isSpeaking}
        activeClass="bg-accent/10 text-accent-text"
        pressed={isSpeaking}
      />
      {/* 分享 */}
      <ActionButton
        icon="share"
        label="分享"
        title="复制分享文案"
        disabled={!hasContent}
        onClick={() => void share()}
      />
    </div>
  )
}

/** 单个操作按钮属性。 */
interface ActionButtonProps {
  /** 图标名。 */
  icon: IconName
  /** 无障碍名称。 */
  label: string
  /** 悬停提示。 */
  title: string
  /** 是否禁用。 */
  disabled?: boolean
  /** 点击回调。 */
  onClick: () => void
  /** 是否处于选中/激活态。 */
  active?: boolean
  /** 激活态的附加样式。 */
  activeClass?: string
  /** 是否为切换按钮（对应 aria-pressed）。 */
  pressed?: boolean
}

/** 统一风格的操作按钮。 */
function ActionButton({
  icon,
  label,
  title,
  disabled = false,
  onClick,
  active = false,
  activeClass,
  pressed
}: ActionButtonProps): JSX.Element {
  const button = (
    <button
      type="button"
      title={title}
      aria-label={label}
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        'rounded-md p-1.5 text-text-muted transition-colors disabled:cursor-not-allowed disabled:opacity-50',
        !disabled && 'hover:bg-surface-2/70 hover:text-text-secondary',
        active && activeClass
      )}
    >
      <Icon name={icon} className="size-3.5" />
    </button>
  )

  // 禁用按钮不触发悬停事件，因此把提示放到外层容器上。
  return disabled ? (
    <span title={title} className="inline-flex">
      {button}
    </span>
  ) : (
    button
  )
}
