/**
 * CodeMirror 6 编辑器（按需懒加载）。
 *
 * 只做高亮、括号匹配、搜索与撤销；类型诊断交给终端里的 tsc。
 */
import { useEffect, useRef, type JSX } from 'react'
import { Compartment, EditorState } from '@codemirror/state'
import {
  EditorView,
  drawSelection,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers
} from '@codemirror/view'
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab
} from '@codemirror/commands'
import { highlightSelectionMatches, searchKeymap } from '@codemirror/search'
import {
  bracketMatching,
  foldGutter,
  foldKeymap,
  indentOnInput,
  LanguageDescription,
  syntaxHighlighting
} from '@codemirror/language'
import { languages } from '@codemirror/language-data'
import {
  workspaceCodeHighlight,
  workspaceCodeTheme
} from './code-editor-theme'

/** 编辑器组件。 */
export function CodeEditor({
  path,
  value,
  onChange,
  onSave,
  visible = true
}: {
  path: string
  value: string
  onChange: (value: string) => void
  onSave: () => void
  /** 单栏标签切回代码时重新测量，避免 CodeMirror 保持隐藏时的尺寸。 */
  visible?: boolean
}): JSX.Element {
  const containerRef = useRef<HTMLDivElement>(null)
  const viewRef = useRef<EditorView | null>(null)
  const languageCompartment = useRef(new Compartment())
  const onChangeRef = useRef(onChange)
  const onSaveRef = useRef(onSave)

  useEffect(() => {
    onChangeRef.current = onChange
    onSaveRef.current = onSave
  })

  useEffect(() => {
    if (!containerRef.current) return
    const view = new EditorView({
      state: EditorState.create({
        doc: value,
        extensions: [
          lineNumbers(),
          highlightActiveLineGutter(),
          highlightActiveLine(),
          drawSelection(),
          history(),
          bracketMatching(),
          indentOnInput(),
          foldGutter(),
          syntaxHighlighting(workspaceCodeHighlight),
          highlightSelectionMatches(),
          keymap.of([
            {
              key: 'Mod-s',
              preventDefault: true,
              run: () => {
                onSaveRef.current()
                return true
              }
            },
            ...defaultKeymap,
            ...historyKeymap,
            ...searchKeymap,
            ...foldKeymap,
            indentWithTab
          ]),
          workspaceCodeTheme,
          languageCompartment.current.of([]),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) {
              onChangeRef.current(update.state.doc.toString())
            }
          }),
          EditorView.lineWrapping
        ]
      }),
      parent: containerRef.current
    })
    viewRef.current = view
    return () => {
      view.destroy()
      viewRef.current = null
    }
    // 只在切换文件时重建编辑器；内容变化由下面的 effect 同步。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path])

  // 按文件名动态加载语言；加载完成后热替换语言扩展，不重建编辑器。
  useEffect(() => {
    const view = viewRef.current
    const description = LanguageDescription.matchFilename(languages, path)
    if (!view || !description) return
    let cancelled = false
    void description
      .load()
      .then((support) => {
        if (cancelled || viewRef.current !== view) return
        view.dispatch({
          effects: languageCompartment.current.reconfigure(support)
        })
      })
      .catch(() => {
        // 语言包加载失败时保持纯文本，不影响编辑/保存。
      })
    return () => {
      cancelled = true
    }
  }, [path])

  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    const current = view.state.doc.toString()
    if (current !== value) {
      view.dispatch({ changes: { from: 0, to: current.length, insert: value } })
    }
  }, [value])

  // 从隐藏的单栏标签切回时，CodeMirror 需要重新测量容器尺寸。
  useEffect(() => {
    if (visible) viewRef.current?.requestMeasure()
  }, [visible])

  return <div ref={containerRef} className="h-full min-h-0 overflow-hidden" />
}

export default CodeEditor
