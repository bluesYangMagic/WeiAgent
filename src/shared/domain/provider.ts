/**
 * 供应商与模型的领域类型。
 *
 * 能力标签采用三态语义：有标签即可据此判断，空/未知则交由供应商决定。
 */

/** 模型能力标签，由自动推断或用户手动覆盖产生。 */
export type Capability =
  // 纯文本对话
  | 'text'
  // 可理解图片
  | 'vision'
  // 可直接读取 PDF
  | 'pdf'
  // 可直接接收原生视频
  | 'video-native'
  // 需要先抽帧才能理解视频
  | 'video-frames'
  // 支持工具调用（v1 不启用本地工具执行）
  | 'tools'
  // 返回推理过程
  | 'reasoning'
  // 可生成图片；生成模型通常不具备聊天能力
  | 'image-gen'
  // 可生成视频（通常是异步任务）
  | 'video-gen'
  // 明确的“仅文本”标记；缺失表示未知而非不支持
  | 'text-only'

/** 供应商协议适配器类型。 */
export type AdapterKind = 'openai' | 'anthropic' | 'gemini' | 'openai-compatible'

/** 一个可选的模型。 */
export interface ModelInfo {
  /** 模型 ID，即请求体里发送的 `model` 值。 */
  id: string
  /** 展示名称；缺省时前端回退到 `id`。 */
  label?: string
  /** 能力标签列表；空数组表示未知。 */
  capabilities: Capability[]
  /** 为 true 表示能力来自手动覆盖而非自动推断。 */
  capabilitiesOverridden?: boolean
}

/** 供应商及其配置状态。 */
export interface ProviderInfo {
  /** 供应商 ID。 */
  id: string
  /** 展示名称。 */
  label: string
  /** 协议适配器类型。 */
  adapter: AdapterKind
  /** 内置默认 Base URL；不适用时为 null。 */
  defaultBaseUrl: string | null
  /** 用户自定义 Base URL；为空表示使用默认值。 */
  baseUrl?: string | null
  /** 该供应商是否必须配置 API Key。 */
  requiresKey: boolean
  /** 本地是否已保存 Key；仅返回布尔值，Key 本身永不离开主进程。 */
  hasKey: boolean
  /** 已知模型列表，可能为空。 */
  models: ModelInfo[]
  /** 最近一次连通性验证时间的 ISO 字符串；从未验证为 null。 */
  lastValidatedAt: string | null
}

/** 供应商连通性测试/保存 Key 的结果。 */
export interface ProviderTestResult {
  /** 是否成功。 */
  ok: boolean
  /** 可直接展示的说明。 */
  message: string
  /** 验证过程中拉取到的模型列表。 */
  models?: ModelInfo[]
}
