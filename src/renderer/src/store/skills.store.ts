/**
 * AI 技能 UI 状态。
 *
 * 技能定义由主进程持久化；这里保持列表、提供 CRUD，并在 AI 通过对话
 * 保存技能后重新拉取（`skill:changed` 推送）。
 */
import { create } from 'zustand'
import type { Skill, SkillChangedPush, SkillSaveInput } from '@shared/domain/skill'
import { errorMessage } from '../lib/format'
import { useAppStore } from './app.store'
import { setSkillChangedHandler } from './skills.stream'

interface SkillsState {
  skills: Skill[]
  loaded: boolean
  load: () => Promise<void>
  save: (input: SkillSaveInput) => Promise<Skill | null>
  /** 批量导入：顺序保存、聚合错误，结束后只刷新一次。 */
  importSkills: (
    inputs: SkillSaveInput[],
    onProgress?: (done: number, total: number) => void
  ) => Promise<{
    saved: number
    failed: Array<{ name: string; message: string }>
  }>
  remove: (id: string) => Promise<void>
  setDefault: (id: string, enabled: boolean) => Promise<void>
  handleChanged: (push: SkillChangedPush) => void
}

/** 导入深度：>0 时暂停推送触发的全量刷新（AI toast 仍保留）。 */
let importDepth = 0

function notifyError(error: unknown): void {
  useAppStore.getState().notify('error', errorMessage(error))
}

/** 技能 store。 */
export const useSkillsStore = create<SkillsState>((set, get) => ({
  skills: [],
  loaded: false,

  load: async () => {
    try {
      const skills = await window.api.skills.list()
      set({ skills, loaded: true })
    } catch (error) {
      set({ loaded: true })
      notifyError(error)
    }
  },

  save: async (input) => {
    try {
      const skill = await window.api.skills.save(input)
      await get().load()
      return skill
    } catch (error) {
      notifyError(error)
      return null
    }
  },

  importSkills: async (inputs, onProgress) => {
    if (inputs.length === 0) return { saved: 0, failed: [] }
    importDepth += 1
    let saved = 0
    const failed: Array<{ name: string; message: string }> = []
    try {
      for (let index = 0; index < inputs.length; index += 1) {
        const input = inputs[index]!
        try {
          await window.api.skills.save(input)
          saved += 1
        } catch (error) {
          failed.push({ name: input.name, message: errorMessage(error) })
        }
        onProgress?.(index + 1, inputs.length)
      }
    } finally {
      importDepth -= 1
      if (importDepth === 0) await get().load()
    }
    return { saved, failed }
  },

  remove: async (id) => {
    try {
      await window.api.skills.remove({ id })
      await get().load()
      useAppStore.getState().notify('success', '技能已删除')
    } catch (error) {
      notifyError(error)
    }
  },

  setDefault: async (id, enabled) => {
    // 乐观更新，失败时回滚。
    const previous = get().skills
    set({
      skills: previous.map((skill) =>
        skill.id === id ? { ...skill, enabledByDefault: enabled } : skill
      )
    })
    try {
      await window.api.skills.setDefault({ id, enabled })
    } catch (error) {
      set({ skills: previous })
      notifyError(error)
    }
  },

  handleChanged: (push) => {
    // 批量导入会逐项触发推送；只在导入结束后统一刷新，避免 N 次全量加载。
    if (importDepth === 0) void get().load()
    if (push.source === 'ai') {
      useAppStore
        .getState()
        .notify('success', `AI 已保存技能：${push.skill.name}`)
    }
  }
}))

setSkillChangedHandler((push) => useSkillsStore.getState().handleChanged(push))
