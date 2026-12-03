/**
 * AI 技能管理页。
 *
 * 技能 = 可复用的系统指令 + 工具开关；这里负责列表、编辑、默认启用，
 * 并提供「让 AI 帮我建」入口（把提示词模板放进对话输入框）。
 */
import {
  useEffect,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type JSX
} from 'react'
import { SKILL_LIMITS } from '@shared/constants/limits'
import type { Skill, SkillTool } from '@shared/domain/skill'
import { SKILL_TOOLS } from '@shared/domain/skill'
import {
  buildImportInputs,
  parseSkillFile,
  planSkillImport,
  type ImportAction,
  type ImportPlanItem,
  type ParsedSkillItem
} from '@shared/lib/skill-import'
import { useAppStore } from '../../store/app.store'
import { useChatStore } from '../../store/chat.store'
import { useSkillsStore } from '../../store/skills.store'
import { GlassPanel } from '../../components/ui/GlassPanel'
import { Icon } from '../../components/ui/Icon'
import { hintClass, inputClass, labelClass } from '../../components/ui/form'
import { cn } from '../../lib/format'
import { readSkillFile, snapshotDrop, type DropSnapshot } from './skill-file'

interface Draft {
  id?: string
  name: string
  description: string
  instructions: string
  tools: SkillTool[]
  enabledByDefault: boolean
}

const AI_PROMPT = [
  '帮我创建一个技能：',
  '- 名称：',
  '- 用途：',
  '- 规则：1. ',
  '  2. '
].join('\n')

function toolLabel(tool: SkillTool): string {
  return tool === 'image' ? '生图' : '识图'
}

/** 技能页。 */
export function SkillsView(): JSX.Element {
  const skills = useSkillsStore((state) => state.skills)
  const loaded = useSkillsStore((state) => state.loaded)
  const load = useSkillsStore((state) => state.load)
  const save = useSkillsStore((state) => state.save)
  const remove = useSkillsStore((state) => state.remove)
  const setDefault = useSkillsStore((state) => state.setDefault)
  const importSkills = useSkillsStore((state) => state.importSkills)
  const notify = useAppStore((state) => state.notify)
  const settings = useAppStore((state) => state.settings)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [saving, setSaving] = useState(false)
  const [preview, setPreview] = useState<{
    plan: ImportPlanItem[]
    errors: string[]
  } | null>(null)
  const [actions, setActions] = useState<Record<number, ImportAction>>({})
  const [importing, setImporting] = useState(false)
  const [progress, setProgress] = useState({ done: 0, total: 0 })
  const [failures, setFailures] = useState<Array<{ name: string; message: string }>>(
    []
  )
  const [dragActive, setDragActive] = useState(false)
  const dragDepthRef = useRef(0)
  const fileInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!loaded) void load()
  }, [loaded, load])

  // 统一 Escape：先关导入预览，再关编辑抽屉；导入中不响应。
  useEffect(() => {
    if (!draft && !preview) return
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || importing) return
      if (preview) {
        setPreview(null)
        setActions({})
        setFailures([])
      } else {
        setDraft(null)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [draft, preview, importing])

  // 窗口失焦/拖拽取消时重置覆盖层，避免一直显示。
  useEffect(() => {
    const reset = (): void => {
      dragDepthRef.current = 0
      setDragActive(false)
    }
    window.addEventListener('blur', reset)
    window.addEventListener('dragend', reset)
    return () => {
      window.removeEventListener('blur', reset)
      window.removeEventListener('dragend', reset)
    }
  }, [])

  const startNew = (): void => {
    setDraft({
      name: '',
      description: '',
      instructions: '',
      tools: [],
      enabledByDefault: false
    })
  }

  const startEdit = (skill: Skill): void => {
    setDraft({
      id: skill.id,
      name: skill.name,
      description: skill.description,
      instructions: skill.instructions,
      tools: [...skill.tools],
      enabledByDefault: skill.enabledByDefault
    })
  }

  const askAi = (): void => {
    useChatStore.getState().setDraft(AI_PROMPT)
    useAppStore.getState().setView('chat')
  }

  const toggleTool = (tool: SkillTool): void => {
    setDraft((current) => {
      if (!current) return current
      const tools = current.tools.includes(tool)
        ? current.tools.filter((item) => item !== tool)
        : [...current.tools, tool]
      return { ...current, tools }
    })
  }

  const commit = async (): Promise<void> => {
    if (!draft || saving) return
    if (!draft.name.trim() || !draft.instructions.trim()) {
      notify('error', '请填写技能名称与指令')
      return
    }
    setSaving(true)
    const saved = await save({
      ...(draft.id ? { id: draft.id } : {}),
      name: draft.name,
      description: draft.description,
      instructions: draft.instructions,
      tools: draft.tools,
      enabledByDefault: draft.enabledByDefault
    })
    setSaving(false)
    if (saved) {
      notify('success', `已保存技能「${saved.name}」`)
      setDraft(null)
    }
  }

  const openPreview = (plan: ImportPlanItem[], errors: string[]): void => {
    const defaults: Record<number, ImportAction> = {}
    for (const entry of plan) defaults[entry.index] = entry.defaultAction
    setDraft(null)
    setFailures([])
    setActions(defaults)
    setPreview({ plan, errors })
  }

  const handleFiles = async (snapshot: DropSnapshot): Promise<void> => {
    const errors: string[] = []
    if (snapshot.directoryCount > 0) errors.push('暂不支持导入文件夹')
    if (snapshot.entryCount > SKILL_LIMITS.importFiles) {
      errors.push(`一次最多导入 ${SKILL_LIMITS.importFiles} 个文件`)
    }
    const files = snapshot.files.slice(0, SKILL_LIMITS.importFiles)

    // 冲突与容量必须基于最新列表，避免用未加载/过期技能做规划。
    await useSkillsStore.getState().load()
    const existing = useSkillsStore.getState().skills

    const items: ParsedSkillItem[] = []
    for (const file of files) {
      const result = await readSkillFile(file)
      if ('error' in result && result.error) {
        errors.push(result.error)
        continue
      }
      const parsed = parseSkillFile(file.name, result.text ?? '')
      errors.push(...parsed.errors)
      items.push(...parsed.items)
    }
    if (items.length > SKILL_LIMITS.importItems) {
      errors.push(`一次最多导入 ${SKILL_LIMITS.importItems} 个技能，其余已忽略`)
      items.length = SKILL_LIMITS.importItems
    }
    if (items.length === 0 && errors.length === 0) {
      notify('error', '没有可导入的技能')
      return
    }
    openPreview(planSkillImport(items, existing), errors)
  }

  const hasFiles = (event: ReactDragEvent): boolean =>
    Array.from(event.dataTransfer.types).includes('Files')

  const onDragEnter = (event: ReactDragEvent): void => {
    if (!hasFiles(event)) return
    // 即使编辑器打开也要阻止默认行为，避免 Chromium 直接打开文件。
    event.preventDefault()
    if (draft || importing) return
    dragDepthRef.current += 1
    setDragActive(true)
  }
  const onDragOver = (event: ReactDragEvent): void => {
    if (!hasFiles(event)) return
    event.preventDefault()
  }
  const onDragLeave = (event: ReactDragEvent): void => {
    if (dragDepthRef.current === 0) return
    event.preventDefault()
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
    if (dragDepthRef.current === 0) setDragActive(false)
  }
  const onDrop = (event: ReactDragEvent): void => {
    if (!hasFiles(event)) return
    event.preventDefault()
    dragDepthRef.current = 0
    setDragActive(false)
    if (draft) {
      notify('error', '请先关闭编辑器再导入文件')
      return
    }
    if (importing) return
    // dataTransfer 只在本次事件内有效，必须同步快照。
    void handleFiles(snapshotDrop(event.dataTransfer))
  }

  const closePreview = (): void => {
    if (importing) return
    setPreview(null)
    setActions({})
    setFailures([])
  }

  const runImport = async (): Promise<void> => {
    if (!preview || importing) return
    const built = buildImportInputs(preview.plan, actions, skills)
    const inputs = built.items.map((entry) => entry.input)
    if (inputs.length === 0) {
      notify('error', '没有可导入的技能')
      return
    }
    setImporting(true)
    setFailures([])
    setProgress({ done: 0, total: inputs.length })
    const result = await importSkills(inputs, (done, total) =>
      setProgress({ done, total })
    )
    setImporting(false)
    if (result.failed.length === 0) {
      notify('success', `已导入 ${result.saved} 个技能`)
      setPreview(null)
      setActions({})
      return
    }
    // 部分失败：只保留失败行，便于修正后重试。
    const failedNames = new Set(result.failed.map((item) => item.name))
    const failedIndexes = new Set(
      built.items
        .filter((entry) => failedNames.has(entry.name))
        .map((entry) => entry.index)
    )
    setPreview({
      plan: preview.plan.filter((entry) => failedIndexes.has(entry.index)),
      errors: []
    })
    setFailures(result.failed)
    notify(
      'error',
      `已导入 ${result.saved} 个，${result.failed.length} 个失败：${
        result.failed[0]?.message ?? ''
      }`
    )
  }

  return (
    <div
      className="relative flex h-full min-h-0 flex-col overflow-hidden"
      onDragEnter={onDragEnter}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      <header className="flex min-h-16 shrink-0 flex-wrap items-center justify-between gap-3 border-b border-border px-3 py-2 @md:px-6">
        <div className="min-w-0">
          <h1 className="flex items-center gap-2 text-sm font-medium text-text-primary">
            <Icon name="sparkle" className="size-4 text-primary" />
            AI 技能
          </h1>
          <p className="mt-0.5 text-[11px] text-text-muted">
            把可复用的规则与工具偏好保存为技能，在对话输入框上方勾选启用。
          </p>
        </div>
        <div className="flex items-center gap-1.5">
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept=".md,.markdown,.json,.txt"
            className="hidden"
            onChange={(event) => {
              // FileList 是 live 的：先快照，再清空，最后异步读取。
              const files = Array.from(event.target.files ?? [])
              event.target.value = ''
              if (files.length === 0) return
              void handleFiles({
                files,
                directoryCount: 0,
                entryCount: files.length
              })
            }}
          />
          <button
            type="button"
            disabled={importing}
            onClick={() => fileInputRef.current?.click()}
            className="flex h-8 items-center gap-1.5 rounded-lg border border-border px-2.5 text-[11px] text-text-secondary hover:border-primary/30 hover:text-text-primary disabled:opacity-40"
          >
            <Icon name="file" className="size-3.5" />
            上传文件
          </button>
          <button
            type="button"
            onClick={askAi}
            className="flex h-8 items-center gap-1.5 rounded-lg border border-border px-2.5 text-[11px] text-text-secondary hover:border-primary/30 hover:text-text-primary"
          >
            <Icon name="sparkle" className="size-3.5 text-primary" />
            让 AI 帮我建
          </button>
          <button
            type="button"
            onClick={startNew}
            className="flex h-8 items-center gap-1.5 rounded-lg border border-primary/30 bg-primary/15 px-2.5 text-[11px] text-primary hover:bg-primary/20"
          >
            <Icon name="plus" className="size-3.5" />
            新建技能
          </button>
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-4 @md:px-6">
        <div className="mx-auto max-w-5xl">
          {skills.length === 0 ? (
            <div className="rounded-xl border border-dashed border-border px-4 py-12 text-center">
              <Icon name="sparkle" className="mx-auto size-6 text-text-muted" />
              <p className="mt-2 text-[12px] text-text-secondary">还没有技能</p>
              <p className="mx-auto mt-1 max-w-md text-[11px] leading-relaxed text-text-muted">
                创建第一个技能，或直接在对话里说「帮我创建一个技能，要求……」；
                也可以把 .md / .json / .txt 文件拖到这里，或点击「上传文件」。
              </p>
              <button
                type="button"
                onClick={startNew}
                className="mt-3 rounded-lg border border-primary/30 bg-primary/15 px-3 py-1.5 text-[11px] text-primary hover:bg-primary/20"
              >
                新建技能
              </button>
            </div>
          ) : (
            <div className="grid gap-3 @2xl:grid-cols-2">
              {skills.map((skill) => (
                <GlassPanel key={skill.id} className="flex flex-col gap-2 p-4">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <h2 className="truncate text-[12px] font-medium text-text-primary">
                        {skill.name}
                      </h2>
                      <p className="mt-0.5 line-clamp-2 text-[11px] leading-relaxed text-text-muted">
                        {skill.description || '未填写说明'}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-0.5">
                      <button
                        type="button"
                        title="编辑技能"
                        onClick={() => startEdit(skill)}
                        className="flex size-7 items-center justify-center rounded text-text-muted hover:bg-surface-2 hover:text-text-secondary"
                      >
                        <Icon name="pencil" className="size-3.5" />
                      </button>
                      <button
                        type="button"
                        title="删除技能"
                        onClick={() => {
                          if (confirm(`删除技能「${skill.name}」？`)) {
                            void remove(skill.id)
                          }
                        }}
                        className="flex size-7 items-center justify-center rounded text-danger/80 hover:bg-danger/10"
                      >
                        <Icon name="trash" className="size-3.5" />
                      </button>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    {skill.tools.length > 0 ? (
                      skill.tools.map((tool) => (
                        <span
                          key={tool}
                          className="rounded-full border border-primary/25 bg-primary/[0.08] px-2 py-0.5 text-[9px] text-primary"
                        >
                          {toolLabel(tool)}
                        </span>
                      ))
                    ) : (
                      <span className="text-[9px] text-text-muted">仅提示词</span>
                    )}
                    <span className="font-mono text-[9px] text-text-muted">
                      {skill.instructions.length} 字符
                    </span>
                  </div>

                  <label className="mt-auto flex items-center justify-between border-t border-border/60 pt-2 text-[10px] text-text-muted">
                    默认启用
                    <input
                      type="checkbox"
                      checked={skill.enabledByDefault}
                      onChange={(event) =>
                        void setDefault(skill.id, event.target.checked)
                      }
                      className="accent-primary"
                    />
                  </label>
                </GlassPanel>
              ))}
            </div>
          )}
        </div>
      </div>

      {dragActive ? (
        <div className="pointer-events-none absolute inset-0 z-40 flex flex-col items-center justify-center gap-2 border-2 border-dashed border-primary/60 bg-void/80">
          <Icon name="file" className="size-8 text-primary" />
          <p className="text-[12px] text-text-primary">松开以导入技能文件</p>
          <p className="text-[10px] text-text-muted">
            支持 .md / .json / .txt，单文件 ≤ 1MB
          </p>
        </div>
      ) : null}

      {preview ? (
        <ImportPreview
          plan={preview.plan}
          actions={actions}
          existing={skills}
          errors={preview.errors}
          failures={failures}
          importing={importing}
          progress={progress}
          onAction={(index, action) =>
            setActions((current) => ({ ...current, [index]: action }))
          }
          onClose={closePreview}
          onConfirm={() => void runImport()}
        />
      ) : null}

      {draft && !preview ? (
        <>
          <div
            className="absolute inset-0 z-20 bg-void/50"
            onClick={() => setDraft(null)}
            aria-hidden="true"
          />
          <aside className="absolute right-0 top-0 z-30 flex h-full w-full max-w-md flex-col border-l border-border bg-surface-1 shadow-2xl">
            <div className="flex h-12 shrink-0 items-center justify-between border-b border-border px-3">
              <span className="font-mono text-[10px] uppercase tracking-wider text-text-muted">
                {draft.id ? '编辑技能' : '新建技能'}
              </span>
              <button
                type="button"
                onClick={() => setDraft(null)}
                className="rounded p-1 text-text-muted hover:bg-surface-2"
                aria-label="关闭"
              >
                <Icon name="close" className="size-4" />
              </button>
            </div>

            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-3">
              <div>
                <label className={labelClass} htmlFor="skill-name">
                  名称
                </label>
                <input
                  id="skill-name"
                  value={draft.name}
                  maxLength={60}
                  onChange={(event) =>
                    setDraft({ ...draft, name: event.target.value })
                  }
                  placeholder="例如：代码审查"
                  className={inputClass}
                />
              </div>

              <div>
                <label className={labelClass} htmlFor="skill-description">
                  说明
                </label>
                <input
                  id="skill-description"
                  value={draft.description}
                  maxLength={300}
                  onChange={(event) =>
                    setDraft({ ...draft, description: event.target.value })
                  }
                  placeholder="一句话说明这个技能做什么"
                  className={inputClass}
                />
              </div>

              <div>
                <label className={labelClass} htmlFor="skill-instructions">
                  指令
                </label>
                <textarea
                  id="skill-instructions"
                  value={draft.instructions}
                  maxLength={20_000}
                  rows={10}
                  onChange={(event) =>
                    setDraft({ ...draft, instructions: event.target.value })
                  }
                  placeholder="写给模型的规则/步骤，会拼接到系统提示词。"
                  className={cn(inputClass, 'resize-y font-mono text-[12px]')}
                />
                <p className={hintClass}>
                  {draft.instructions.length} / 20000 字符
                </p>
              </div>

              <div>
                <span className={labelClass}>工具</span>
                <div className="flex flex-wrap gap-1.5">
                  {SKILL_TOOLS.map((tool) => {
                    const active = draft.tools.includes(tool)
                    return (
                      <button
                        key={tool}
                        type="button"
                        aria-pressed={active}
                        onClick={() => toggleTool(tool)}
                        className={cn(
                          'rounded-full border px-2.5 py-1 text-[10px]',
                          active
                            ? 'border-primary/40 bg-primary/15 text-primary'
                            : 'border-border text-text-muted hover:text-text-secondary'
                        )}
                      >
                        {toolLabel(tool)}
                      </button>
                    )
                  })}
                </div>
                <p className={hintClass}>
                  勾选工具后，本次对话只启用这些工具；不勾选任何工具则沿用全局默认。
                  未勾选「识图」时，纯文本模型将无法读取附件图片。
                </p>
                {draft.tools.some(
                  (tool) =>
                    (tool === 'image' &&
                      !(settings.imageToolProviderId && settings.imageToolModel)) ||
                    (tool === 'vision' &&
                      !(settings.visionToolProviderId && settings.visionToolModel))
                ) ? (
                  <p className="mt-1.5 rounded border border-warning/25 bg-warning/[0.07] px-2 py-1.5 text-[10px] leading-relaxed text-warning">
                    已勾选的工具尚未在设置页配置，对话中不会生效。
                  </p>
                ) : null}
              </div>

              <label className="flex items-center justify-between rounded-lg border border-border bg-surface-0/60 px-3 py-2.5 text-[11px] text-text-secondary">
                新对话默认启用
                <input
                  type="checkbox"
                  checked={draft.enabledByDefault}
                  onChange={(event) =>
                    setDraft({
                      ...draft,
                      enabledByDefault: event.target.checked
                    })
                  }
                  className="accent-primary"
                />
              </label>
            </div>

            <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border p-3">
              <button
                type="button"
                onClick={() => setDraft(null)}
                className="rounded-lg px-3 py-1.5 text-[11px] text-text-muted hover:bg-surface-2 hover:text-text-secondary"
              >
                取消
              </button>
              <button
                type="button"
                disabled={saving}
                onClick={() => void commit()}
                className="rounded-lg border border-primary/30 bg-primary/15 px-3 py-1.5 text-[11px] text-primary hover:bg-primary/20 disabled:opacity-50"
              >
                {saving ? '保存中…' : '保存技能'}
              </button>
            </div>
          </aside>
        </>
      ) : null}
    </div>
  )
}

/** 导入动作的小按钮。 */
function ActionButton({
  active,
  disabled,
  onClick,
  children
}: {
  active: boolean
  disabled?: boolean
  onClick: () => void
  children: string
}): JSX.Element {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className={cn(
        'rounded border px-1.5 py-0.5 text-[9px] disabled:opacity-40',
        active
          ? 'border-primary/40 bg-primary/15 text-primary'
          : 'border-border text-text-muted hover:text-text-secondary'
      )}
    >
      {children}
    </button>
  )
}

/** 导入预览抽屉。 */
function ImportPreview({
  plan,
  actions,
  existing,
  errors,
  failures,
  importing,
  progress,
  onAction,
  onClose,
  onConfirm
}: {
  plan: ImportPlanItem[]
  actions: Record<number, ImportAction>
  existing: Skill[]
  errors: string[]
  failures: Array<{ name: string; message: string }>
  importing: boolean
  progress: { done: number; total: number }
  onAction: (index: number, action: ImportAction) => void
  onClose: () => void
  onConfirm: () => void
}): JSX.Element {
  const built = buildImportInputs(plan, actions, existing)
  const byIndex = new Map(built.items.map((entry) => [entry.index, entry]))
  const blockedByIndex = new Map(
    built.blocked.map((entry) => [entry.index, entry])
  )
  const updateCount = built.items.filter((entry) => entry.action === 'update').length
  const roomFull = existing.length >= SKILL_LIMITS.maxSkills
  const total = built.items.length
  const defaultWarning = built.defaultEnabledCount > SKILL_LIMITS.maxActive

  return (
    <>
      <div
        className="absolute inset-0 z-20 bg-void/50"
        onClick={onClose}
        aria-hidden="true"
      />
      <aside className="absolute right-0 top-0 z-30 flex h-full w-full max-w-xl flex-col border-l border-border bg-surface-1 shadow-2xl">
        <div className="flex h-12 shrink-0 items-center justify-between border-b border-border px-3">
          <span className="font-mono text-[10px] uppercase tracking-wider text-text-muted">
            导入技能
          </span>
          <button
            type="button"
            disabled={importing}
            onClick={onClose}
            className="rounded p-1 text-text-muted hover:bg-surface-2 disabled:opacity-40"
            aria-label="关闭"
          >
            <Icon name="close" className="size-4" />
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-3">
          {failures.length > 0 ? (
            <div className="rounded-lg border border-danger/30 bg-danger/[0.06] p-2 text-[10px] leading-relaxed text-danger">
              上次导入失败：
              {failures.map((item) => (
                <p key={item.name} className="mt-0.5">
                  {item.name}：{item.message}
                </p>
              ))}
            </div>
          ) : null}

          {errors.length > 0 ? (
            <div className="rounded-lg border border-warning/25 bg-warning/[0.07] p-2 text-[10px] leading-relaxed text-warning">
              部分内容无法导入：
              {errors.map((message) => (
                <p key={message} className="mt-0.5">
                  {message}
                </p>
              ))}
            </div>
          ) : null}

          {plan.length === 0 ? (
            <p className="rounded-lg border border-dashed border-border px-3 py-6 text-center text-[11px] text-text-muted">
              没有可导入的技能。
            </p>
          ) : null}

          {plan.map((entry) => {
            const action = actions[entry.index] ?? entry.defaultAction
            const builtItem = byIndex.get(entry.index)
            const blocked = blockedByIndex.get(entry.index)
            const match = entry.match
            const tools = entry.item.tools ?? match?.tools ?? []
            const finalName = builtItem?.name ?? entry.resolvedName
            return (
              <div
                key={entry.index}
                className={cn(
                  'rounded-lg border bg-surface-0/60 p-2.5',
                  blocked ? 'border-danger/30' : 'border-border'
                )}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="truncate text-[11px] text-text-primary">
                      {finalName}
                    </p>
                    <p className="truncate text-[9px] text-text-muted">
                      {entry.item.label}
                    </p>
                  </div>
                  <span
                    className={cn(
                      'shrink-0 rounded-full border px-1.5 py-0.5 text-[8px]',
                      match
                        ? 'border-warning/30 text-warning'
                        : 'border-primary/25 text-primary'
                    )}
                  >
                    {match ? '同名' : '新技能'}
                  </span>
                </div>

                {entry.item.description ?? match?.description ? (
                  <p className="mt-1 line-clamp-2 text-[10px] leading-relaxed text-text-muted">
                    {entry.item.description ?? match?.description}
                  </p>
                ) : null}

                <div className="mt-1 flex flex-wrap items-center gap-1.5">
                  {tools.map((tool) => (
                    <span
                      key={tool}
                      className="rounded border border-primary/25 px-1 text-[8px] text-primary/80"
                    >
                      {toolLabel(tool)}
                    </span>
                  ))}
                  <span className="font-mono text-[9px] text-text-muted">
                    {entry.item.instructions.length} 字符
                  </span>
                  {match ? (
                    <span className="text-[9px] text-text-muted">
                      更新会覆盖名称/说明/指令/工具
                    </span>
                  ) : null}
                </div>

                {entry.warnings.length > 0 ? (
                  <p className="mt-1 text-[9px] leading-relaxed text-warning">
                    {entry.warnings.join('；')}
                  </p>
                ) : null}
                {blocked ? (
                  <p className="mt-1 text-[9px] text-danger">{blocked.reason}</p>
                ) : null}

                <div className="mt-2 flex flex-wrap items-center gap-1">
                  {match ? (
                    <ActionButton
                      active={action === 'update'}
                      disabled={importing}
                      onClick={() => onAction(entry.index, 'update')}
                    >
                      更新
                    </ActionButton>
                  ) : (
                    <ActionButton
                      active={action === 'create'}
                      disabled={importing || roomFull}
                      onClick={() => onAction(entry.index, 'create')}
                    >
                      新建
                    </ActionButton>
                  )}
                  {match ? (
                    <ActionButton
                      active={action === 'copy'}
                      disabled={importing || roomFull}
                      onClick={() => onAction(entry.index, 'copy')}
                    >
                      新建副本
                    </ActionButton>
                  ) : null}
                  <ActionButton
                    active={action === 'skip'}
                    disabled={importing}
                    onClick={() => onAction(entry.index, 'skip')}
                  >
                    跳过
                  </ActionButton>
                </div>
              </div>
            )
          })}

          {defaultWarning ? (
            <p className="rounded-lg border border-warning/25 bg-warning/[0.07] px-2 py-1.5 text-[10px] leading-relaxed text-warning">
              默认启用技能已超过 {SKILL_LIMITS.maxActive} 个，部分不会进入每次对话。
            </p>
          ) : null}
        </div>

        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border p-3">
          <span className="text-[10px] text-text-muted">
            {total} 项{updateCount > 0 ? ` · 覆盖 ${updateCount}` : ''}
          </span>
          {importing ? (
            <span className="text-[10px] text-primary">
              导入中 {progress.done}/{progress.total}
            </span>
          ) : (
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onClose}
                className="rounded-lg px-3 py-1.5 text-[11px] text-text-muted hover:bg-surface-2 hover:text-text-secondary"
              >
                取消
              </button>
              <button
                type="button"
                disabled={total === 0}
                onClick={onConfirm}
                className="rounded-lg border border-primary/30 bg-primary/15 px-3 py-1.5 text-[11px] text-primary hover:bg-primary/20 disabled:opacity-50"
              >
                {updateCount > 0 ? `覆盖并导入 ${total} 项` : `导入 ${total} 项`}
              </button>
            </div>
          )}
        </div>
      </aside>
    </>
  )
}
