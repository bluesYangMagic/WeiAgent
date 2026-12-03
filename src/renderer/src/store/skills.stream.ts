/**
 * 技能变更推送的稳定订阅点。
 *
 * 与工作台/聊天一样，监听器放在不可热替换的模块里，避免 Vite HMR 后
 * store 实例更换导致监听失效。
 */
import type { SkillChangedPush } from '@shared/domain/skill'

type SkillChangedHandler = (push: SkillChangedPush) => void

let handler: SkillChangedHandler | null = null

if (typeof window !== 'undefined' && window.api?.skills) {
  window.api.skills.onChanged((push) => handler?.(push))
}

/** 替换技能变更 handler。 */
export function setSkillChangedHandler(next: SkillChangedHandler | null): void {
  handler = next
}
