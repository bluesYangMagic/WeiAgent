/**
 * 代码语法高亮。
 *
 * 只打包 highlight.js 的 core 与常用语言，避免全量语言包；渲染进程在
 * sandbox 内运行且 CSP 禁止远程脚本/eval，因此高亮必须本地完成。
 * `highlightCode` 返回 highlight.js 已转义的 HTML；未知语言返回 null，
 * 由组件以纯文本渲染，绝不把模型内容直接当作 HTML。
 */
import hljs from 'highlight.js/lib/core'
import bash from 'highlight.js/lib/languages/bash'
import c from 'highlight.js/lib/languages/c'
import cpp from 'highlight.js/lib/languages/cpp'
import csharp from 'highlight.js/lib/languages/csharp'
import css from 'highlight.js/lib/languages/css'
import diff from 'highlight.js/lib/languages/diff'
import dockerfile from 'highlight.js/lib/languages/dockerfile'
import go from 'highlight.js/lib/languages/go'
import java from 'highlight.js/lib/languages/java'
import javascript from 'highlight.js/lib/languages/javascript'
import json from 'highlight.js/lib/languages/json'
import kotlin from 'highlight.js/lib/languages/kotlin'
import markdown from 'highlight.js/lib/languages/markdown'
import php from 'highlight.js/lib/languages/php'
import python from 'highlight.js/lib/languages/python'
import ruby from 'highlight.js/lib/languages/ruby'
import rust from 'highlight.js/lib/languages/rust'
import scss from 'highlight.js/lib/languages/scss'
import sql from 'highlight.js/lib/languages/sql'
import swift from 'highlight.js/lib/languages/swift'
import typescript from 'highlight.js/lib/languages/typescript'
import xml from 'highlight.js/lib/languages/xml'
import yaml from 'highlight.js/lib/languages/yaml'

/** 已闭合代码可高亮的最大字符数。 */
export const HIGHLIGHT_MAX_CHARS = 100_000
/** 已闭合代码可高亮的最大行数。 */
export const HIGHLIGHT_MAX_LINES = 2_000
/** 流式未闭合代码可高亮的最大字符数；超过先纯文本展示。 */
export const STREAMING_HIGHLIGHT_MAX_CHARS = 20_000

hljs.registerLanguage('bash', bash)
hljs.registerLanguage('c', c)
hljs.registerLanguage('cpp', cpp)
hljs.registerLanguage('csharp', csharp)
hljs.registerLanguage('css', css)
hljs.registerLanguage('diff', diff)
hljs.registerLanguage('dockerfile', dockerfile)
hljs.registerLanguage('go', go)
hljs.registerLanguage('java', java)
hljs.registerLanguage('javascript', javascript)
hljs.registerLanguage('json', json)
hljs.registerLanguage('kotlin', kotlin)
hljs.registerLanguage('markdown', markdown)
hljs.registerLanguage('php', php)
hljs.registerLanguage('python', python)
hljs.registerLanguage('ruby', ruby)
hljs.registerLanguage('rust', rust)
hljs.registerLanguage('scss', scss)
hljs.registerLanguage('sql', sql)
hljs.registerLanguage('swift', swift)
hljs.registerLanguage('typescript', typescript)
hljs.registerLanguage('xml', xml)
hljs.registerLanguage('yaml', yaml)

/**
 * 高亮代码并返回可直接插入 `<code>` 的 HTML。
 *
 * `highlight.js` v11 对未注册语言会抛错，因此先用 `getLanguage` 守卫；
 * `ignoreIllegals` 让流式/不完整代码也能尽量着色。任何异常都回退到纯文本。
 */
export function highlightCode(code: string, languageId: string | null): string | null {
  if (!languageId || !hljs.getLanguage(languageId)) return null
  try {
    return hljs.highlight(code, { language: languageId, ignoreIllegals: true }).value
  } catch {
    return null
  }
}
