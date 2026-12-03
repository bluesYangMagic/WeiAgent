/**
 * 应用级状态：启动标志、当前视图、侧车状态、供应商列表、设置与 Toast。
 *
 * 这是渲染进程最基础的一个 store，聊天与生成 store 都依赖它提供的
 * 供应商数据和通知能力。
 */
import { create } from 'zustand'
import type { AppSettings } from '@shared/domain/settings'
import { DEFAULT_SETTINGS } from '@shared/domain/settings'
import type { ProviderInfo } from '@shared/domain/provider'
import type { SidecarStatusPush } from '@shared/domain/stream'
import { errorMessage } from '../lib/format'

/** 主视图标识。 */
export type View = 'chat' | 'workspace' | 'skills' | 'providers' | 'settings'

/** 轻量提示条。 */
export interface Toast {
  /** 语义类型，决定颜色与停留时长。 */
  kind: 'info' | 'success' | 'error'
  /** 展示文案。 */
  message: string
}

/** 应用级 store 的完整形状。 */
interface AppState {
  /** 初始化是否完成；false 时显示启动画面。 */
  booted: boolean
  /** 当前主视图。 */
  view: View
  /** 侧车状态。 */
  status: SidecarStatusPush
  /** 供应商列表（含模型与 Key 状态）。 */
  providers: ProviderInfo[]
  /** 当前应用设置。 */
  settings: AppSettings
  /** 当前提示条；null 表示不显示。 */
  toast: Toast | null
  /** 初始化状态与设置；并发调用共享同一个 Promise。 */
  initialize: () => Promise<void>
  /** 切换主视图。 */
  setView: (view: View) => void
  /** 更新侧车状态。 */
  setStatus: (status: SidecarStatusPush) => void
  /** 重新拉取供应商列表；失败仅记录日志。 */
  refreshProviders: () => Promise<void>
  /** 乐观更新设置并在失败时回滚。 */
  saveSettings: (patch: Partial<AppSettings>) => Promise<boolean>
  /** 显示提示条，自动关闭。 */
  notify: (kind: Toast['kind'], message: string) => void
  /** 立即关闭提示条。 */
  dismissToast: () => void
}

// 模块级单例：React 严格模式会重复触发 effect，用共享 Promise 避免重复初始化。
let initPromise: Promise<void> | null = null
// 模块级计时器：新提示会重置上一个提示的关闭时间。
let toastTimer: ReturnType<typeof setTimeout> | null = null

export const useAppStore = create<AppState>()((set, get) => ({
  booted: false,
  view: 'chat',
  status: { status: 'starting' },
  providers: [],
  settings: DEFAULT_SETTINGS,
  toast: null,

  /** 并行读取侧车状态与设置，然后拉取供应商；无论成败都结束启动画面。 */
  initialize: () => {
    initPromise ??= (async () => {
      try {
        const [status, settings] = await Promise.all([
          window.api.app.getStatus(),
          window.api.settings.get()
        ])
        set({ status, settings })
        await get().refreshProviders()
      } catch (error) {
        get().notify('error', errorMessage(error))
      } finally {
        set({ booted: true })
      }
    })()
    return initPromise
  },

  setView: (view) => set({ view }),

  setStatus: (status) => set({ status }),

  /** 供应商列表依赖侧车就绪；失败时保留旧列表并写控制台。 */
  refreshProviders: async () => {
    try {
      const providers = await window.api.providers.list()
      set({ providers })
    } catch (error) {
      console.warn('无法加载供应商列表', errorMessage(error))
    }
  },

  /** 先本地更新以获得即时反馈，写入失败再恢复旧值并提示。 */
  saveSettings: async (patch) => {
    const previous = get().settings
    set({ settings: { ...previous, ...patch } })
    try {
      const settings = await window.api.settings.set(patch)
      set({ settings })
      return true
    } catch (error) {
      set({ settings: previous })
      get().notify('error', errorMessage(error))
      return false
    }
  },

  /** 错误提示停留更久（6 秒），其余 3.2 秒。 */
  notify: (kind, message) => {
    if (toastTimer) clearTimeout(toastTimer)
    set({ toast: { kind, message } })
    toastTimer = setTimeout(() => set({ toast: null }), kind === 'error' ? 6000 : 3200)
  },

  dismissToast: () => {
    if (toastTimer) clearTimeout(toastTimer)
    set({ toast: null })
  }
}))
