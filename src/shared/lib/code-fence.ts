/**
 * 围栏代码块解析。
 *
 * 消息正文目前按纯文本展示；这里只负责把 ``` / ~~~ 围栏拆成「文本 / 代码」
 * 片段，让渲染层给代码块加编辑器样式。刻意不引入完整 Markdown：粗体、列表
 * 等仍按原文显示，也不解析或渲染任何 HTML。
 */

/** 一个代码语言在 UI 中的元数据。 */
export interface CodeLanguageMeta {
  /** highlight.js 注册的规范语言 ID。 */
  id: string
  /** 展示名称，如 TypeScript。 */
  label: string
  /** 下载文件推荐扩展名（不含点）。 */
  extension: string
}

/** 普通文本片段。 */
export interface CodeTextSegment {
  type: 'text'
  /** 原样文本（不含围栏）。 */
  content: string
}

/** 围栏代码片段。 */
export interface CodeFenceSegment {
  type: 'code'
  /** 围栏之间的原始代码；不含围栏行。 */
  content: string
  /** 归一化后的语言 token；未标注为 null。 */
  language: string | null
  /** 是否遇到关闭围栏；流式未结束时为 false。 */
  closed: boolean
}

/** 正文拆分结果。 */
export type MessageSegment = CodeTextSegment | CodeFenceSegment

/** 语言别名 → highlight.js ID / 展示名 / 扩展名。 */
const LANGUAGE_ALIASES: Record<string, CodeLanguageMeta> = {
  ts: { id: 'typescript', label: 'TypeScript', extension: 'ts' },
  typescript: { id: 'typescript', label: 'TypeScript', extension: 'ts' },
  tsx: { id: 'typescript', label: 'TSX', extension: 'tsx' },
  js: { id: 'javascript', label: 'JavaScript', extension: 'js' },
  javascript: { id: 'javascript', label: 'JavaScript', extension: 'js' },
  jsx: { id: 'javascript', label: 'JSX', extension: 'jsx' },
  py: { id: 'python', label: 'Python', extension: 'py' },
  python: { id: 'python', label: 'Python', extension: 'py' },
  sh: { id: 'bash', label: 'Shell', extension: 'sh' },
  shell: { id: 'bash', label: 'Shell', extension: 'sh' },
  bash: { id: 'bash', label: 'Shell', extension: 'sh' },
  zsh: { id: 'bash', label: 'Shell', extension: 'sh' },
  json: { id: 'json', label: 'JSON', extension: 'json' },
  jsonc: { id: 'json', label: 'JSON', extension: 'json' },
  html: { id: 'xml', label: 'HTML', extension: 'html' },
  xml: { id: 'xml', label: 'XML', extension: 'xml' },
  svg: { id: 'xml', label: 'SVG', extension: 'svg' },
  css: { id: 'css', label: 'CSS', extension: 'css' },
  scss: { id: 'scss', label: 'SCSS', extension: 'scss' },
  sql: { id: 'sql', label: 'SQL', extension: 'sql' },
  go: { id: 'go', label: 'Go', extension: 'go' },
  golang: { id: 'go', label: 'Go', extension: 'go' },
  rust: { id: 'rust', label: 'Rust', extension: 'rs' },
  rs: { id: 'rust', label: 'Rust', extension: 'rs' },
  java: { id: 'java', label: 'Java', extension: 'java' },
  c: { id: 'c', label: 'C', extension: 'c' },
  h: { id: 'c', label: 'C', extension: 'h' },
  cpp: { id: 'cpp', label: 'C++', extension: 'cpp' },
  'c++': { id: 'cpp', label: 'C++', extension: 'cpp' },
  cc: { id: 'cpp', label: 'C++', extension: 'cpp' },
  cs: { id: 'csharp', label: 'C#', extension: 'cs' },
  csharp: { id: 'csharp', label: 'C#', extension: 'cs' },
  php: { id: 'php', label: 'PHP', extension: 'php' },
  rb: { id: 'ruby', label: 'Ruby', extension: 'rb' },
  ruby: { id: 'ruby', label: 'Ruby', extension: 'rb' },
  swift: { id: 'swift', label: 'Swift', extension: 'swift' },
  kt: { id: 'kotlin', label: 'Kotlin', extension: 'kt' },
  kotlin: { id: 'kotlin', label: 'Kotlin', extension: 'kt' },
  yaml: { id: 'yaml', label: 'YAML', extension: 'yaml' },
  yml: { id: 'yaml', label: 'YAML', extension: 'yaml' },
  md: { id: 'markdown', label: 'Markdown', extension: 'md' },
  markdown: { id: 'markdown', label: 'Markdown', extension: 'md' },
  diff: { id: 'diff', label: 'Diff', extension: 'diff' },
  patch: { id: 'diff', label: 'Diff', extension: 'diff' },
  dockerfile: { id: 'dockerfile', label: 'Dockerfile', extension: 'dockerfile' },
  docker: { id: 'dockerfile', label: 'Dockerfile', extension: 'dockerfile' }
}

/** 解析围栏 info string；未知语言返回 null。 */
export function resolveCodeLanguage(
  info: string | null | undefined
): CodeLanguageMeta | null {
  const token = (info ?? '')
    .trim()
    .toLowerCase()
    .replace(/^language-/, '')
    .replace(/^[.{]+/, '')
    .replace(/[}]+$/, '')
  if (!token) return null
  return LANGUAGE_ALIASES[token] ?? null
}

/** 开头围栏匹配结果。 */
interface FenceOpen {
  char: '`' | '~'
  length: number
  indent: number
  info: string
}

/** 匹配 ``` / ~~~ 开头行；4 个及以上空格缩进不算围栏。 */
function matchFenceOpen(line: string): FenceOpen | null {
  const match = line.match(/^( {0,3})(`{3,}|~{3,})(.*)$/)
  if (!match) return null
  const indent = match[1]?.length ?? 0
  const fence = match[2] ?? ''
  const rest = match[3] ?? ''
  const char = fence[0]
  if (char !== '`' && char !== '~') return null
  // 反引号围栏的 info string 不能包含反引号（CommonMark）。
  if (char === '`' && rest.includes('`')) return null
  const first = rest.trim().split(/\s+/)[0] ?? ''
  const info = first
    .replace(/^language-/, '')
    .replace(/^[.{]+/, '')
    .replace(/[}]+$/, '')
    .toLowerCase()
  return { char, length: fence.length, indent, info }
}

/** 关闭围栏：同字符、长度不小于开头、无 info string。 */
function isClosingFence(line: string, char: '`' | '~', length: number): boolean {
  const match = line.match(/^ {0,3}(`{3,}|~{3,})\s*$/)
  if (!match) return false
  const fence = match[1] ?? ''
  return fence[0] === char && fence.length >= length
}

/** 按开头围栏缩进移除最多 N 个前导空格。 */
function dedent(line: string, indent: number): string {
  let remove = 0
  while (remove < indent && line[remove] === ' ') remove += 1
  return line.slice(remove)
}

/** 去掉文本段两端各一个换行，避免代码块前后出现双空行。 */
function trimBoundaryNewlines(text: string): string {
  return text.replace(/^\n/, '').replace(/\n$/, '')
}

/**
 * 把正文拆成文本段与代码段。
 *
 * 未闭合围栏保留为 `closed: false`，供流式渲染显示“生成中”；内容为空的
 * 未闭合块由渲染层跳过，避免刚收到开头围栏时闪出一个空编辑器。
 */
export function splitCodeFences(content: string): MessageSegment[] {
  const normalized = content.replace(/^﻿/, '').replace(/\r\n?/g, '\n')
  const lines = normalized.split('\n')
  const segments: MessageSegment[] = []
  let textLines: string[] = []
  let index = 0

  const flushText = (): void => {
    if (textLines.length === 0) return
    const text = trimBoundaryNewlines(textLines.join('\n'))
    if (text.length > 0) segments.push({ type: 'text', content: text })
    textLines = []
  }

  while (index < lines.length) {
    const line = lines[index] ?? ''
    const open = matchFenceOpen(line)
    if (!open) {
      textLines.push(line)
      index += 1
      continue
    }

    flushText()
    const codeLines: string[] = []
    index += 1
    let closed = false
    while (index < lines.length) {
      const current = lines[index] ?? ''
      if (isClosingFence(current, open.char, open.length)) {
        closed = true
        index += 1
        break
      }
      codeLines.push(dedent(current, open.indent))
      index += 1
    }

    segments.push({
      type: 'code',
      content: codeLines.join('\n'),
      language: open.info || null,
      closed
    })
  }

  flushText()
  return segments
}
