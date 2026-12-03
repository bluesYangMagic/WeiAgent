/**
 * 正在流式输出的助手回复（尚未落库为终态）。
 *
 * 展示推理增量、正文、工具调用与错误；正文为空时按“已收到内容”与
 * “尚未收到内容”给出不同的等待提示。
 */
import type { JSX } from 'react'
import type { StreamState, ToolRun } from '../../store/chat.store'
import { cn } from '../../lib/format'
import { Icon } from '../../components/ui/Icon'
import { StreamingCursor } from '../../components/ui/StreamingCursor'
import { MediaAttachment } from './MediaAttachment'
import { MessageContent } from './MessageContent'

/** 内置生图工具的进度/结果卡片。 */
function GenerateImageCard({ run }: { run: ToolRun }): JSX.Element {
  const progress = Math.max(0, Math.min(100, run.progress))
  const done = run.status === 'succeeded'
  const failed = run.status === 'failed'
  const label = done
    ? '已完成'
    : failed
      ? '生成失败'
      : run.message || (run.status === 'queued' ? '排队中' : '生成图片中')

  return (
    <div className="rounded-lg border border-primary/20 bg-surface-1/70 px-3 py-2.5">
      <div className="flex items-center gap-2 font-mono text-[10px] tracking-wide">
        <Icon name="image" className="size-3.5 shrink-0 text-primary" />
        <span className="text-primary">generate_image</span>
        <span className={cn('ml-auto', failed ? 'text-danger' : 'text-text-muted')}>{label}</span>
        {done ? null : (
          <span className="font-mono text-[10px] text-text-muted">{progress}%</span>
        )}
      </div>

      {done ? null : (
        <div className="mt-2 h-1 overflow-hidden rounded-full bg-surface-2">
          <div
            className={cn(
              'h-full rounded-full transition-[width] duration-500',
              failed ? 'bg-danger' : 'bg-primary',
              run.status === 'queued' && 'animate-pulse'
            )}
            style={{ width: `${progress}%` }}
          />
        </div>
      )}

      {run.attachment ? (
        <div className="mt-2.5">
          <MediaAttachment attachment={run.attachment} />
        </div>
      ) : null}

      {run.error ? (
        <p className="mt-2 text-[11px] leading-relaxed text-danger">{run.error}</p>
      ) : null}

      {!done && !failed && !run.attachment ? (
        <p className="mt-2 text-[10px] leading-relaxed text-text-muted">
          图片由供应商生成，可能产生费用。
        </p>
      ) : null}
    </div>
  )
}

/** 流式消息组件。 */
export function StreamingMessage({ stream }: { stream: StreamState }): JSX.Element {
  /** 是否已收到任意增量（正文、推理或工具调用）。 */
  const hasBody =
    stream.content.length > 0 ||
    stream.reasoning.length > 0 ||
    stream.toolRuns.length > 0 ||
    Boolean(stream.vision)

  return (
    <article className="animate-rise-in">
      <div className="rounded-xl border border-border bg-surface-1/70 px-4 py-3.5">
        <div className="mb-2 flex items-center gap-2 font-mono text-[10px] uppercase tracking-[0.16em]">
          <span className="text-primary">WeiAgent</span>
          <span className="inline-flex items-center gap-1.5 text-cyan/80">
            <span className="size-1.5 rounded-full bg-cyan animate-[led-pulse_1.4s_ease-in-out_infinite]" />
            正在生成
          </span>
        </div>

        {/* 推理增量 */}
        {stream.reasoning ? (
          <div className="mb-3 border-l border-accent/25 pl-3">
            <p className="mb-1 flex items-center gap-1.5 text-[11px] text-accent-text">
              <Icon name="sparkle" className="size-3.5" />
              推理中
            </p>
            <div className="max-h-52 overflow-y-auto whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-text-secondary">
              {stream.reasoning}
            </div>
          </div>
        ) : null}

        {/* 图片识别工具：转写期间显示状态，完成后隐藏 */}
        {stream.vision && stream.vision.status !== 'done' ? (
          <div
            className={cn(
              'mb-3 flex items-start gap-2 rounded-lg border px-3 py-2 text-[11px] leading-relaxed',
              stream.vision.status === 'failed'
                ? 'border-danger/30 bg-danger/[0.08] text-danger'
                : 'border-primary/20 bg-surface-0/60 text-text-secondary'
            )}
          >
            <Icon
              name={stream.vision.status === 'failed' ? 'alert' : 'image'}
              className="mt-0.5 size-3.5 shrink-0"
            />
            <span>
              {stream.vision.message ||
                (stream.vision.status === 'failed'
                  ? '图片识别失败，请重试或切换模型'
                  : '正在识别图片…')}
            </span>
          </div>
        ) : null}

        {/* 内置生图工具就地展示进度与结果；其它工具仍只展示、不执行。
            与持久化消息一致：附件在上、正文在下。 */}
        {stream.toolRuns.length > 0 ? (
          <div className="mb-3 space-y-2">
            {stream.toolRuns.map((run, index) =>
              run.name === 'generate_image' ? (
                <GenerateImageCard key={`${run.callId ?? run.name}-${index}`} run={run} />
              ) : (
                <details
                  key={`${run.callId ?? run.name}-${index}`}
                  className="rounded-lg border border-border bg-surface-0/60 px-3 py-2"
                >
                  <summary className="cursor-pointer list-none font-mono text-[10px] tracking-wide text-text-muted hover:text-text-secondary [&::-webkit-details-marker]:hidden">
                    工具调用 · {run.name}（未执行）
                  </summary>
                  <pre className="mt-2 max-h-32 overflow-auto whitespace-pre-wrap break-all font-mono text-[10px] text-text-muted">
                    {run.arguments || '{}'}
                  </pre>
                </details>
              )
            )}
          </div>
        ) : null}

        {/* 正文与光标；无正文时显示等待状态 */}
        {stream.content ? (
          <MessageContent
            content={stream.content}
            streaming
            trailing={<StreamingCursor />}
          />
        ) : stream.error ? null : hasBody ? (
          <div className="flex items-center gap-2 text-xs text-text-muted">
            <span className="size-1.5 rounded-full bg-text-muted animate-[led-pulse_1.6s_ease-in-out_infinite]" />
            等待模型输出…
          </div>
        ) : (
          <div className="flex items-center gap-2 text-xs text-text-muted">
            <span className="size-1.5 rounded-full bg-cyan/70 animate-[led-pulse_1.2s_ease-in-out_infinite]" />
            正在连接模型…
          </div>
        )}

        {/* 流内错误（终态仍由主进程写入） */}
        {stream.error ? (
          <div className="mt-3 flex items-start gap-2 rounded-lg border border-danger/30 bg-danger/[0.08] p-3 text-xs leading-relaxed text-danger">
            <Icon name="alert" className="mt-0.5 size-3.5 shrink-0" />
            <p>{stream.error}</p>
          </div>
        ) : null}

        {/* 已返回的 token 用量 */}
        {stream.usage ? (
          <div className="mt-2.5 text-right font-mono text-[10px] text-text-muted">
            ↑ {stream.usage.inputTokens.toLocaleString()} · ↓{' '}
            {stream.usage.outputTokens.toLocaleString()} tokens
          </div>
        ) : null}
      </div>
    </article>
  )
}
