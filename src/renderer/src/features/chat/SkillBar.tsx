/**
 * 对话输入框上方的技能条。
 *
 * 生效列表 = 会话显式选择（`skillIds`）或默认启用技能；点击 chip 会把
 * 当前列表变成显式选择并持久化到会话，AI 保存技能后由 skills store 刷新。
 */
import { useEffect, useRef, useState, type JSX } from 'react'
import type { Skill } from '@shared/domain/skill'
import { useAppStore } from '../../store/app.store'
import { useSkillsStore } from '../../store/skills.store'
import { Icon } from '../../components/ui/Icon'
import { cn } from '../../lib/format'

function toolLabel(tool: Skill['tools'][number]): string {
  return tool === 'image' ? '生图' : '识图'
}

/** 技能条。 */
export function SkillBar({
  skillIds,
  pending,
  onChange
}: {
  /** 当前显式选择；null/undefined = 使用默认启用技能。 */
  skillIds: string[] | null | undefined
  pending: boolean
  /** 持久化新的选择；null = 恢复默认。 */
  onChange: (skillIds: string[] | null) => Promise<void> | void
}): JSX.Element {
  const skills = useSkillsStore((state) => state.skills)
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: MouseEvent): void => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setOpen(false)
      }
    }
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setOpen(false)
    }
    window.addEventListener('mousedown', onPointerDown)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', onPointerDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [open])

  const defaults = skills
    .filter((skill) => skill.enabledByDefault)
    .map((skill) => skill.id)
  const explicit = skillIds
  const effectiveIds =
    explicit === null || explicit === undefined
      ? defaults
      : explicit.filter((id) => skills.some((skill) => skill.id === id))
  const active = skills.filter((skill) => effectiveIds.includes(skill.id))
  const usingDefaults = explicit === null || explicit === undefined

  const persist = async (ids: string[]): Promise<void> => {
    await onChange(ids)
  }

  const toggle = (id: string): void => {
    if (pending) return
    const next = effectiveIds.includes(id)
      ? effectiveIds.filter((item) => item !== id)
      : [...effectiveIds, id]
    void persist(next)
  }

  const resetDefaults = (): void => {
    if (pending || usingDefaults) return
    void onChange(null)
  }

  const manage = (): void => {
    setOpen(false)
    useAppStore.getState().setView('skills')
  }

  return (
    <div ref={rootRef} className="relative mx-1 mb-1.5 flex flex-wrap items-center gap-1">
      <span className="font-mono text-[9px] uppercase tracking-wider text-text-muted">
        技能
      </span>
      {skills.length === 0 ? (
        <button
          type="button"
          disabled={pending}
          onClick={manage}
          className="flex items-center gap-1 rounded-full border border-dashed border-border px-2 py-0.5 text-[10px] text-text-muted hover:border-primary/30 hover:text-text-secondary disabled:opacity-40"
        >
          <Icon name="plus" className="size-3" />
          添加技能
        </button>
      ) : (
        <>
          {active.slice(0, 4).map((skill) => (
            <button
              key={skill.id}
              type="button"
              disabled={pending}
              title={`停用「${skill.name}」`}
              onClick={() => toggle(skill.id)}
              className="flex items-center gap-1 rounded-full border border-primary/40 bg-primary/15 px-2 py-0.5 text-[10px] text-primary disabled:opacity-50"
            >
              {skill.name}
              {skill.tools.map((tool) => (
                <span
                  key={tool}
                  className="rounded bg-primary/15 px-1 text-[8px] text-primary/80"
                >
                  {toolLabel(tool)}
                </span>
              ))}
            </button>
          ))}
          {active.length > 4 ? (
            <span className="text-[9px] text-text-muted">+{active.length - 4}</span>
          ) : null}
          {usingDefaults ? (
            <span className="rounded-full border border-border px-2 py-0.5 text-[9px] text-text-muted">
              默认
            </span>
          ) : null}
          <button
            type="button"
            disabled={pending}
            onClick={() => setOpen((value) => !value)}
            aria-label="选择技能"
            title="选择技能"
            className="flex size-5 items-center justify-center rounded-full border border-border text-text-muted hover:border-primary/30 hover:text-text-secondary disabled:opacity-40"
          >
            <Icon name="plus" className="size-3" />
          </button>
        </>
      )}

      {open ? (
        <div className="absolute bottom-full left-0 z-30 mb-1 w-72 rounded-lg border border-border bg-surface-1 p-2 text-[10px] shadow-xl">
          <div className="flex items-center justify-between px-1 pb-1">
            <span className="font-mono text-[9px] uppercase tracking-wider text-text-muted">
              启用技能
            </span>
            <button
              type="button"
              onClick={manage}
              className="text-[9px] text-primary hover:underline"
            >
              管理
            </button>
          </div>
          <div className="max-h-60 overflow-y-auto">
            {skills.map((skill) => {
              const checked = effectiveIds.includes(skill.id)
              return (
                <button
                  key={skill.id}
                  type="button"
                  disabled={pending}
                  onClick={() => toggle(skill.id)}
                  className={cn(
                    'flex w-full items-start gap-2 rounded px-1.5 py-1.5 text-left disabled:opacity-50',
                    checked
                      ? 'bg-primary/10 text-text-primary'
                      : 'text-text-secondary hover:bg-surface-2/70'
                  )}
                >
                  <span
                    className={cn(
                      'mt-0.5 flex size-3.5 shrink-0 items-center justify-center rounded border',
                      checked
                        ? 'border-primary bg-primary text-void'
                        : 'border-border-strong bg-field'
                    )}
                  >
                    {checked ? <Icon name="check" className="size-2.5" /> : null}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-1">
                      <span className="truncate text-[11px]">{skill.name}</span>
                      {skill.tools.map((tool) => (
                        <span
                          key={tool}
                          className="rounded border border-primary/25 px-1 text-[8px] text-primary/80"
                        >
                          {toolLabel(tool)}
                        </span>
                      ))}
                    </span>
                    {skill.description ? (
                      <span className="mt-0.5 block truncate text-[9px] text-text-muted">
                        {skill.description}
                      </span>
                    ) : null}
                  </span>
                </button>
              )
            })}
          </div>
          <div className="mt-1 flex items-center justify-between border-t border-border px-1 pt-1.5">
            <button
              type="button"
              disabled={pending || usingDefaults}
              onClick={resetDefaults}
              className="text-[9px] text-text-muted hover:text-text-secondary disabled:opacity-40"
            >
              恢复默认
            </button>
            <span className="text-[9px] text-text-muted">
              已选 {active.length}/{skills.length}
            </span>
          </div>
        </div>
      ) : null}
    </div>
  )
}
