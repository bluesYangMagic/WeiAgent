/**
 * 只读代码块：语言标签、行号、语法高亮、复制与下载。
 *
 * 高亮 HTML 仅来自 highlight.js（已转义）；没有语言、代码过大或流式内容
 * 过长时退回纯文本 React 节点，避免把模型输出当作 HTML 渲染。
 */
import { useEffect, useMemo, useRef, useState, type JSX } from 'react'
import { LIMITS } from '@shared/constants/limits'
import { resolveCodeLanguage } from '@shared/lib/code-fence'
import { cn, errorMessage } from '../../lib/format'
import {
  HIGHLIGHT_MAX_CHARS,
  HIGHLIGHT_MAX_LINES,
  STREAMING_HIGHLIGHT_MAX_CHARS,
  highlightCode
} from '../../lib/code-highlight'
import { Icon, type IconName } from '../../components/ui/Icon'
import { useAppStore } from '../../store/app.store'

/** “已复制”状态的保持时长。 */
const COPY_FEEDBACK_MS = 1_500

/** 代码块属性。 */
interface CodeBlockProps {
  /** 围栏之间的原始代码。 */
  code: string
  /** 围栏语言 token；未标注时为 null。 */
  language: string | null
  /** 围栏是否已闭合。 */
  closed: boolean
  /** 是否仍在流式生成（决定“生成中”和下载是否可用）。 */
  streaming: boolean
}

/** 只读代码块。 */
export function CodeBlock({
  code,
  language,
  closed,
  streaming
}: CodeBlockProps): JSX.Element {
  const [copied, setCopied] = useState(false)
  const [saving, setSaving] = useState(false)
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  // 卸载时清理计时器，避免对已卸载组件调用 setState。
  useEffect(() => {
    return () => {
      if (copyTimer.current !== null) clearTimeout(copyTimer.current)
    }
  }, [])

  const meta = useMemo(() => resolveCodeLanguage(language), [language])
  const label = meta?.label ?? (language ? language.slice(0, 20) : '代码')
  const extension = meta?.extension ?? 'txt'
  const lineCount = code.length === 0 ? 1 : code.split('\n').length
  const tooLarge =
    code.length > HIGHLIGHT_MAX_CHARS || lineCount > HIGHLIGHT_MAX_LINES
  const streamingTooLarge =
    streaming && !closed && code.length > STREAMING_HIGHLIGHT_MAX_CHARS
  /** highlight.js 生成的转义 HTML；null 表示按纯文本渲染。 */
  const html = useMemo(() => {
    if (!meta || tooLarge || streamingTooLarge) return null
    return highlightCode(code, meta.id)
  }, [code, meta, tooLarge, streamingTooLarge])

  const canCopy = code.length > 0 && code.length <= LIMITS.maxClipboardChars
  const canDownload =
    code.length > 0 &&
    code.length <= LIMITS.maxCodeSaveChars &&
    !(streaming && !closed)

  /** 短暂显示“已复制”状态。 */
  const flashCopied = (): void => {
    setCopied(true)
    if (copyTimer.current !== null) clearTimeout(copyTimer.current)
    copyTimer.current = setTimeout(() => setCopied(false), COPY_FEEDBACK_MS)
  }

  /** 复制原始代码（不含围栏与行号）。 */
  const copy = async (): Promise<void> => {
    if (!canCopy) return
    try {
      await window.api.app.copyText(code)
      flashCopied()
      useAppStore.getState().notify('success', '代码已复制')
    } catch (error) {
      useAppStore.getState().notify('error', errorMessage(error))
    }
  }

  /** 通过主进程弹出系统保存框并写入 UTF-8 文本。 */
  const download = async (): Promise<void> => {
    if (!canDownload || saving) return
    setSaving(true)
    try {
      const result = await window.api.app.saveText({
        content: code,
        suggestedName: `snippet.${extension}`
      })
      if (result.saved) useAppStore.getState().notify('success', '代码已保存')
    } catch (error) {
      useAppStore.getState().notify('error', errorMessage(error))
    } finally {
      setSaving(false)
    }
  }

  const copyTitle = !canCopy
    ? code.length === 0
      ? '没有可复制的代码'
      : '代码过长，无法通过剪贴板复制'
    : copied
      ? '已复制'
      : '复制代码'
  const downloadTitle = streaming && !closed
    ? '代码仍在生成，完成后可下载'
    : !canDownload
      ? code.length === 0
        ? '没有可下载的代码'
        : '代码过长，无法保存'
      : '下载代码'

  return (
    <figure className="my-3 overflow-hidden rounded-xl border border-code-border bg-code-bg">
      <figcaption className="flex items-center justify-between gap-2 border-b border-code-border bg-code-header px-3 py-1.5">
        <div className="flex min-w-0 items-center gap-2">
          <span className="size-1.5 shrink-0 rounded-full bg-primary/70" aria-hidden="true" />
          <span className="truncate font-mono text-[10px] tracking-wide text-text-secondary">
            {label}
          </span>
          <span className="shrink-0 font-mono text-[9px] text-text-muted">
            {lineCount} 行
          </span>
          {streaming && !closed ? (
            <span className="shrink-0 text-[9px] text-cyan">生成中…</span>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          <CodeActionButton
            icon={copied ? 'check' : 'copy'}
            title={copyTitle}
            disabled={!canCopy}
            active={copied}
            onClick={() => void copy()}
          />
          <CodeActionButton
            icon="download"
            title={downloadTitle}
            disabled={!canDownload || saving}
            onClick={() => void download()}
          />
        </div>
      </figcaption>

      {/* 单一滚动容器：sticky gutter + 不换行代码；高亮 HTML 保持完整不拆行。 */}
      <div className="max-h-[min(480px,60vh)] overflow-auto">
        <div className="flex min-w-max">
          <pre
            aria-hidden="true"
            className="sticky left-0 z-10 shrink-0 select-none border-r border-code-border bg-code-gutter px-3 py-3 text-right font-mono text-[12px] leading-6 text-code-gutter-text"
          >
            {Array.from({ length: lineCount }, (_, index) => index + 1).join('\n')}
          </pre>
          <pre className="shrink-0 px-4 py-3 font-mono text-[12px] leading-6 text-code-text">
            {html ? (
              <code dangerouslySetInnerHTML={{ __html: html }} />
            ) : (
              <code>{code}</code>
            )}
          </pre>
        </div>
      </div>
    </figure>
  )
}

/** 代码块工具栏的小图标按钮（与 MessageActions 的风格保持一致）。 */
function CodeActionButton({
  icon,
  title,
  disabled,
  active = false,
  onClick
}: {
  icon: IconName
  title: string
  disabled: boolean
  active?: boolean
  onClick: () => void
}): JSX.Element {
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        'rounded-md p-1.5 text-text-muted transition-colors',
        disabled
          ? 'opacity-50'
          : 'hover:bg-white/[0.06] hover:text-text-secondary',
        active && 'text-success'
      )}
    >
      <Icon name={icon} className="size-3.5" />
    </button>
  )
}
