/**
 * 应用设置的领域类型。
 *
 * 设置由主进程持久化；渲染进程通过 `settings:get/set` 读写。
 */
import type { ReasoningEffort } from './chat'

/** 代理模式：跟随系统、直连或自定义代理。 */
export type ProxyMode = 'system' | 'direct' | 'custom'

/** 工作台分栏模式下画布/代码共用的工作区标签。 */
export type WorkspacePane = 'canvas' | 'code'

/** 全局设置。 */
export interface AppSettings {
  /** 代理模式。 */
  proxyMode: ProxyMode
  /** 自定义代理 URL；仅 `custom` 模式使用，其余为 null。 */
  proxyUrl: string | null
  /** 附加到每次对话的全局系统提示词；与内置提示拼接。 */
  systemPrompt: string
  /** 是否启用内置助手设定；关闭后只使用 `systemPrompt`。 */
  useDefaultSystemPrompt: boolean
  /** 默认采样温度，取值 0–2；null 表示使用供应商默认值。 */
  temperature: number | null
  /** 默认输出 token 上限；null 表示使用供应商默认值。 */
  maxTokens: number | null
  /** 默认推理强度；null 表示使用供应商默认值。 */
  reasoningEffort: ReasoningEffort | null
  /** 回车是否直接发送；为 false 时回车换行。 */
  sendOnEnter: boolean
  /** 新会话默认使用的供应商 ID。 */
  defaultProviderId: string | null
  /** 新会话默认使用的模型 ID。 */
  defaultModel: string | null
  /** 新会话是否自动升级到供应商列表中的更新版本模型。 */
  autoLatestModel: boolean
  /** 内置图像工具的供应商 ID；与 `imageToolModel` 同时非空时启用。 */
  imageToolProviderId: string | null
  /** 内置图像工具的模型 ID；独立于聊天模型。 */
  imageToolModel: string | null
  /** 图片识别工具的供应商 ID；与 `visionToolModel` 同时非空时启用。 */
  visionToolProviderId: string | null
  /** 图片识别工具的视觉模型 ID；用于给 text-only 聊天模型转写图片。 */
  visionToolModel: string | null
  /** 界面缩放因子，0.75–1.5；默认 1（100%）。 */
  uiScale: number
  /** 主题；当前仅支持深色。 */
  theme: 'dark'
  /** 宽屏工作台上次停留的标签（画布 / 代码）。 */
  workspacePane: WorkspacePane
}

/** 首次启动或缺失字段时使用的默认设置。 */
export const DEFAULT_SETTINGS: AppSettings = {
  proxyMode: 'system',
  proxyUrl: null,
  systemPrompt: '',
  useDefaultSystemPrompt: true,
  temperature: null,
  maxTokens: null,
  reasoningEffort: null,
  sendOnEnter: true,
  defaultProviderId: null,
  defaultModel: null,
  autoLatestModel: true,
  imageToolProviderId: null,
  imageToolModel: null,
  visionToolProviderId: null,
  visionToolModel: null,
  uiScale: 1,
  theme: 'dark',
  workspacePane: 'canvas'
}
