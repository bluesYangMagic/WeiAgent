/**
 * 消息正文渲染。
 *
 * 用户消息保持纯文本；助手消息按标准 Markdown/GFM 渲染（标题、列表、
 * 表格、引用、行内代码、链接等），围栏代码块继续复用 CodeBlock。
 * 不启用 rehype-raw，AI 返回的原始 HTML 不会被当作 HTML 执行。
 */
import {
  Children,
  isValidElement,
  useMemo,
  type JSX,
  type ReactNode
} from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkBreaks from 'remark-breaks'
import remarkGfm from 'remark-gfm'
import { cn } from '../../lib/format'
import { CodeBlock } from './CodeBlock'

/** 正文渲染属性。 */
interface MessageContentProps {
  /** 消息正文。 */
  content: string
  /** 是否仍在流式生成。 */
  streaming?: boolean
  /** 是否按 Markdown/代码块渲染；用户消息保持纯文本。 */
  renderCode?: boolean
  /** 流式光标等尾部节点。 */
  trailing?: ReactNode
}

/** 从 React 节点中提取纯文本（用于 pre 内的代码）。 */
function extractText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(extractText).join('')
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return extractText(node.props.children)
  }
  return ''
}

/** 消息正文。 */
export function MessageContent({
  content,
  streaming = false,
  renderCode = true,
  trailing
}: MessageContentProps): JSX.Element {
  const components = useMemo<Components>(
    () => ({
      p: ({ children }) => (
        <p className="my-2 break-words leading-[1.7]">{children}</p>
      ),
      h1: ({ children }) => (
        <h1 className="mb-2 mt-4 text-[17px] font-semibold leading-snug text-text-primary">
          {children}
        </h1>
      ),
      h2: ({ children }) => (
        <h2 className="mb-2 mt-4 text-[16px] font-semibold leading-snug text-text-primary">
          {children}
        </h2>
      ),
      h3: ({ children }) => (
        <h3 className="mb-1.5 mt-3 text-[15px] font-semibold leading-snug text-text-primary">
          {children}
        </h3>
      ),
      h4: ({ children }) => (
        <h4 className="mb-1.5 mt-3 text-[14px] font-semibold leading-snug text-text-primary">
          {children}
        </h4>
      ),
      h5: ({ children }) => (
        <h5 className="mb-1 mt-2 text-[13px] font-semibold leading-snug text-text-primary">
          {children}
        </h5>
      ),
      h6: ({ children }) => (
        <h6 className="mb-1 mt-2 text-[13px] font-semibold leading-snug text-text-secondary">
          {children}
        </h6>
      ),
      ul: ({ children }) => (
        <ul className="my-2 list-disc space-y-1 pl-5">{children}</ul>
      ),
      ol: ({ children }) => (
        <ol className="my-2 list-decimal space-y-1 pl-5">{children}</ol>
      ),
      li: ({ children }) => (
        <li className="break-words leading-[1.65]">{children}</li>
      ),
      strong: ({ children }) => (
        <strong className="font-semibold text-text-primary">{children}</strong>
      ),
      em: ({ children }) => <em className="italic">{children}</em>,
      del: ({ children }) => (
        <del className="text-text-muted line-through">{children}</del>
      ),
      blockquote: ({ children }) => (
        <blockquote className="my-3 border-l-2 border-primary/40 pl-3 text-text-secondary">
          {children}
        </blockquote>
      ),
      code: ({ className, children }) => (
        <code
          className={cn(
            'rounded bg-field px-1 py-0.5 font-mono text-[0.9em] text-accent-text',
            className
          )}
        >
          {children}
        </code>
      ),
      pre: ({ children }) => {
        const child = Children.toArray(children)[0]
        if (
          !isValidElement<{ className?: string; children?: ReactNode }>(child)
        ) {
          return (
            <pre className="my-3 overflow-x-auto rounded-xl border border-code-border bg-code-bg p-3 font-mono text-[12px] leading-relaxed text-code-text">
              {children}
            </pre>
          )
        }
        const language =
          /language-([\w-]+)/.exec(child.props.className ?? '')?.[1] ?? null
        const code = extractText(child.props.children).replace(/\n$/, '')
        return (
          <CodeBlock
            code={code}
            language={language}
            closed={!streaming}
            streaming={streaming}
          />
        )
      },
      table: ({ children }) => (
        <div className="my-3 max-w-full overflow-x-auto">
          <table className="w-full border-collapse text-[13px]">
            {children}
          </table>
        </div>
      ),
      thead: ({ children }) => (
        <thead className="bg-surface-2/60">{children}</thead>
      ),
      tbody: ({ children }) => <tbody>{children}</tbody>,
      tr: ({ children }) => (
        <tr className="border-b border-border/70">{children}</tr>
      ),
      th: ({ children }) => (
        <th className="border border-border px-2 py-1 text-left font-medium text-text-primary">
          {children}
        </th>
      ),
      td: ({ children }) => (
        <td className="border border-border px-2 py-1 align-top text-text-secondary">
          {children}
        </td>
      ),
      hr: () => <hr className="my-4 border-border" />,
      a: ({ href, children }) => (
        <a
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          title={href}
          className="break-words text-primary underline underline-offset-2 hover:text-primary/80"
        >
          {children}
        </a>
      ),
      img: ({ src, alt }) => (
        <img
          src={src}
          alt={alt ?? ''}
          loading="lazy"
          referrerPolicy="no-referrer"
          className="my-2 max-w-full rounded-lg border border-border"
        />
      ),
      input: ({ checked }) => (
        <input
          type="checkbox"
          checked={Boolean(checked)}
          disabled
          readOnly
          className="mr-1.5 size-3.5 align-middle accent-primary"
        />
      )
    }),
    [streaming]
  )

  // 用户消息保持纯文本，不做 Markdown 解析。
  if (!renderCode) {
    return (
      <div className="whitespace-pre-wrap break-words text-[14px] leading-[1.65] text-text-primary">
        {content}
        {trailing}
      </div>
    )
  }

  return (
    <div className="text-[14px] leading-[1.65] text-text-primary [&>*:first-child]:mt-0">
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkBreaks]}
        components={components}
      >
        {content}
      </ReactMarkdown>
      {trailing}
    </div>
  )
}
