/**
 * 工作台代码编辑器的深色主题与语法配色。
 *
 * 与 chat 代码块（globals.css 的 .hljs-*）对齐到同一套 VS Code Dark+ 色板；
 * 背景比 oneDark 更深，避免在深色工作台里显得发灰。
 */
import { HighlightStyle } from '@codemirror/language'
import { EditorView } from '@codemirror/view'
import { tags as t } from '@lezer/highlight'

/** 语法 token 配色。 */
export const workspaceCodeHighlight = HighlightStyle.define([
  {
    tag: [t.comment, t.lineComment, t.blockComment],
    color: '#7ca668',
    fontStyle: 'italic'
  },
  {
    tag: [t.keyword, t.controlKeyword, t.moduleKeyword, t.operatorKeyword],
    color: '#c586c0'
  },
  {
    tag: [t.string, t.special(t.string), t.regexp],
    color: '#ce9178'
  },
  {
    tag: [t.number, t.bool, t.null],
    color: '#b5cea8'
  },
  {
    tag: [t.function(t.variableName), t.function(t.propertyName)],
    color: '#dcdcaa'
  },
  {
    tag: [t.typeName, t.className, t.namespace, t.standard(t.typeName)],
    color: '#4ec9b0'
  },
  {
    tag: [t.variableName, t.propertyName, t.definition(t.variableName)],
    color: '#9cdcfe'
  },
  {
    tag: [t.constant(t.variableName), t.standard(t.name)],
    color: '#4fc1ff'
  },
  { tag: [t.tagName], color: '#569cd6' },
  { tag: [t.attributeName], color: '#9cdcfe' },
  { tag: [t.operator, t.punctuation, t.bracket], color: '#d4d4d4' },
  { tag: [t.heading], color: '#569cd6', fontWeight: 'bold' },
  { tag: [t.link, t.url], color: '#4fc1ff', textDecoration: 'underline' },
  { tag: [t.emphasis], fontStyle: 'italic' },
  { tag: [t.strong], fontWeight: 'bold' },
  { tag: [t.invalid], color: '#f44747' }
])

/** 编辑器深色主题。 */
export const workspaceCodeTheme = EditorView.theme(
  {
    '&': {
      height: '100%',
      backgroundColor: '#161616',
      color: '#d4d4d4',
      fontSize: '14px'
    },
    '.cm-scroller': { fontFamily: 'JetBrains Mono, monospace' },
    '.cm-content': { caretColor: '#aeafad', lineHeight: '1.6' },
    '.cm-cursor, .cm-dropCursor': { borderLeftColor: '#aeafad' },
    '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': {
      backgroundColor: '#264f78'
    },
    '.cm-gutters': {
      backgroundColor: '#121212',
      color: '#9a9a9a',
      borderRight: '1px solid #2b2b2b'
    },
    '.cm-activeLine': { backgroundColor: '#ffffff08' },
    '.cm-activeLineGutter': { backgroundColor: '#ffffff08', color: '#c6c6c6' },
    '.cm-selectionMatch': { backgroundColor: '#3a3d4155' },
    '.cm-matchingBracket, .cm-nonmatchingBracket': {
      backgroundColor: '#3a3d41',
      outline: '1px solid #88888855'
    },
    '.cm-foldPlaceholder': {
      backgroundColor: '#2a2a2a',
      border: 'none',
      color: '#cccccc'
    },
    '.cm-searchMatch': { backgroundColor: '#623315' },
    '.cm-searchMatch.cm-searchMatch-selected': { backgroundColor: '#9e6a03' },
    '.cm-tooltip': { backgroundColor: '#202020', border: '1px solid #2b2b2b' },
    '.cm-lineNumbers .cm-gutterElement': { padding: '0 8px 0 12px' }
  },
  { dark: true }
)
