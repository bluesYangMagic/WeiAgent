/**
 * 对话顶栏的供应商/模型选择器。
 *
 * 模型输入框同时支持下拉候选与自由输入：中转服务可能提供不在 /models
 * 列表里的模型，因此未知 ID 会原样保留。
 */
import { useEffect, useState, type JSX } from 'react'
import type { Conversation } from '@shared/domain/conversation'
import { isChatModel, pickPreferredModelId, resolveModelId } from '@shared/lib/model'
import { useAppStore } from '../../store/app.store'
import { useChatStore } from '../../store/chat.store'
import { CyberSelect } from '../../components/ui/CyberSelect'

/** 模型选择器属性。 */
export function ModelPicker({ conversation }: { conversation: Conversation }): JSX.Element {
  const providers = useAppStore((state) => state.providers)
  const setModel = useChatStore((state) => state.setModel)
  /** 输入框草稿：失焦/回车时才提交，避免每敲一个字就写库。 */
  const [modelDraft, setModelDraft] = useState(conversation.model)

  // 切换会话或外部修改模型时同步草稿。
  useEffect(() => {
    setModelDraft(conversation.model)
  }, [conversation.id, conversation.model])

  const provider = providers.find((item) => item.id === conversation.providerId)
  /** datalist 的唯一 ID（同一页面可能有多个会话切换器）。 */
  const listId = `model-options-${conversation.id}`

  /** 提交模型输入：空白时回退，已知显示名规范化为真实 ID。 */
  const commit = (): void => {
    const raw = modelDraft.trim()
    if (!raw) {
      setModelDraft(conversation.model)
      return
    }
    // 粘贴供应商显示名（如 "DeepSeek-V4.1-Flash"）时必须落库真实 ID；
    // 未知 ID 保持原样——中转服务可能提供 /models 列表中缺失的模型。
    const resolved = resolveModelId(raw, provider?.models ?? [])
    setModelDraft(resolved.id)
    if (resolved.id !== conversation.model) {
      void setModel(conversation.providerId, resolved.id)
    }
  }

  /**
   * 切换供应商。
   *
   * 保留该供应商保存的默认模型；开启自动最新版本时，仅在同家族、版本更高
   * 且能力不降级的情况下升级。空列表时不把旧供应商的模型 ID 带过去。
   */
  const switchProvider = (providerId: string): void => {
    const next = providers.find((item) => item.id === providerId)
    if (!next) return
    const app = useAppStore.getState()
    if (!next.hasKey) {
      app.notify('error', `请先在供应商页完成 ${next.label} 的配置`)
      return
    }
    const savedDefault =
      app.settings.defaultProviderId === next.id ? app.settings.defaultModel : null
    const nextModel =
      pickPreferredModelId(next, savedDefault, app.settings.autoLatestModel) ??
      next.models.find((model) => isChatModel(model))?.id ??
      null
    if (!nextModel) {
      app.notify('info', `${next.label} 暂无可用聊天模型，请先到供应商页刷新或手动输入模型 ID`)
      return
    }
    setModelDraft(nextModel)
    void setModel(next.id, nextModel)
  }

  return (
    <div className="flex min-w-0 flex-wrap items-center justify-end gap-2">
      <CyberSelect
        value={conversation.providerId}
        onChange={(event) => switchProvider(event.target.value)}
        className="h-[34px] w-[96px] py-0 text-xs @md:w-[116px] @lg:w-[148px]"
        aria-label="选择供应商"
      >
        {!provider ? <option value={conversation.providerId}>{conversation.providerId}</option> : null}
        {providers.map((item) => (
          <option key={item.id} value={item.id} disabled={!item.hasKey}>
            {item.label}
            {item.hasKey ? '' : '（未配置）'}
          </option>
        ))}
      </CyberSelect>

      <div className="relative">
        <input
          value={modelDraft}
          list={listId}
          onChange={(event) => setModelDraft(event.target.value)}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              commit()
              event.currentTarget.blur()
            } else if (event.key === 'Escape') {
              setModelDraft(conversation.model)
              event.currentTarget.blur()
            }
          }}
          spellCheck={false}
          aria-label="选择或输入模型 ID"
          title="可从候选列表选择，也可直接输入完整模型 ID 后回车"
          placeholder="模型 ID"
          className="h-[34px] w-[112px] min-w-0 rounded-lg border border-border-strong bg-field px-3 font-mono text-[11px] text-text-primary placeholder:text-text-muted transition-colors hover:border-primary/30 focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary/50 @md:w-[140px] @xl:w-[184px]"
        />
        <datalist id={listId}>
          {provider?.models.map((item) => (
            <option key={item.id} value={item.id}>
              {item.label ?? item.id}
            </option>
          ))}
        </datalist>
      </div>
    </div>
  )
}
