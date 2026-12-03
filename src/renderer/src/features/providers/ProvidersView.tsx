/**
 * 供应商配置页：左侧列表、右侧详情。
 *
 * 详情面板可设置 API Key / Base URL / 默认模型 / 模型能力标记。
 * 密钥只以密文形式进入主进程，界面永远不会回显已保存的明文。
 */
import { useEffect, useRef, useState, type JSX } from 'react'
import type {
  Capability,
  ModelInfo,
  ProviderInfo,
  ProviderTestResult
} from '@shared/domain/provider'
import { isChatModel, pickPreferredModelId, resolveModelId } from '@shared/lib/model'
import { isOfficialDeepSeekEndpoint, normalizeBaseUrl } from '@shared/lib/url'
import { cn, errorMessage, formatRelative } from '../../lib/format'
import { useAppStore } from '../../store/app.store'
import { Button } from '../../components/ui/Button'
import { CyberSelect } from '../../components/ui/CyberSelect'
import { GlassPanel } from '../../components/ui/GlassPanel'
import { Icon } from '../../components/ui/Icon'
import { StatusLed } from '../../components/ui/StatusLed'
import { hintClass, inputClass, labelClass } from '../../components/ui/form'

/** 能力标签的短中文名（用于模型列表小标签）。 */
const CAPABILITY_LABEL: Record<string, string> = {
  vision: '视觉',
  reasoning: '推理',
  tools: '工具',
  'video-native': '视频',
  'video-frames': '视频帧',
  'text-only': '仅文本',
  pdf: 'PDF',
  'image-gen': '图片生成',
  'video-gen': '视频生成'
}

/** 可手动覆盖的能力标记；覆盖值优先于自动推断。 */
const CAPABILITY_TOGGLES: { tag: Capability; label: string }[] = [
  { tag: 'vision', label: '视觉输入' },
  { tag: 'video-frames', label: '视频抽帧' },
  { tag: 'video-native', label: '视频原生' },
  { tag: 'image-gen', label: '图片生成' },
  { tag: 'video-gen', label: '视频生成' },
  { tag: 'text-only', label: '仅文本' }
]

/** 供应商页。 */
export function ProvidersView(): JSX.Element {
  const providers = useAppStore((state) => state.providers)
  const status = useAppStore((state) => state.status)
  const settings = useAppStore((state) => state.settings)
  const refreshProviders = useAppStore((state) => state.refreshProviders)
  /** 左侧当前选中的供应商 ID。 */
  const [selectedId, setSelectedId] = useState<string | null>(null)

  // 首次加载或选中项消失时，自动选中默认供应商（其次为已配置项）。
  useEffect(() => {
    if (providers.length === 0) return
    if (selectedId && providers.some((provider) => provider.id === selectedId)) return
    const preferred =
      providers.find((provider) => provider.id === settings.defaultProviderId) ??
      providers.find((provider) => provider.hasKey) ??
      providers[0]
    setSelectedId(preferred?.id ?? null)
  }, [providers, selectedId, settings.defaultProviderId])

  const selected = providers.find((provider) => provider.id === selectedId) ?? null

  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="flex min-h-16 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2 @md:px-6">
        <div className="min-w-0">
          <h2 className="text-sm font-medium text-text-primary">供应商</h2>
          <p className="mt-0.5 text-[11px] text-text-muted">
            API Key 使用本机主密钥加密保存，不会写入日志或返回给界面。
          </p>
        </div>
        <Button
          variant="ghost"
          size="sm"
          className="shrink-0"
          onClick={() => void refreshProviders()}
          disabled={status.status !== 'ready'}
        >
          <Icon name="refresh" className="size-3.5" />
          刷新列表
        </Button>
      </header>

      <div className="flex min-h-0 flex-1 flex-col @2xl:flex-row">
        {/* 窄内容区：下拉选择供应商，避免横向滚动条与可访问性问题 */}
        <div className="shrink-0 border-b border-border p-2 @2xl:hidden">
          <CyberSelect
            value={selectedId ?? ''}
            onChange={(event) => setSelectedId(event.target.value)}
            aria-label="选择供应商"
            className="w-full"
          >
            {providers.length === 0 ? <option value="">暂无供应商</option> : null}
            {providers.map((provider) => (
              <option key={provider.id} value={provider.id}>
                {provider.label}
                {provider.hasKey ? '' : '（未配置）'}
              </option>
            ))}
          </CyberSelect>
        </div>

        {/* 供应商列表（宽内容区） */}
        <div className="hidden shrink-0 overflow-y-auto border-r border-border p-3 @2xl:block @2xl:w-[220px] @4xl:w-[280px]">
          {providers.length === 0 ? (
            <p className="px-3 py-10 text-center text-xs leading-relaxed text-text-muted">
              {status.status === 'ready' ? '暂无供应商' : '正在等待本地服务就绪…'}
            </p>
          ) : (
            <ul className="space-y-1.5">
              {providers.map((provider) => {
                const active = provider.id === selectedId
                return (
                  <li key={provider.id}>
                    <button
                      type="button"
                      onClick={() => setSelectedId(provider.id)}
                      className={cn(
                        'relative w-full rounded-xl border p-3 text-left transition-colors',
                        active
                          ? 'border-primary/30 bg-primary/10'
                          : 'border-border bg-surface-1/60 hover:border-border-strong hover:bg-surface-1/70'
                      )}
                    >
                      {active ? (
                        <span className="absolute left-0 top-3 h-[calc(100%-24px)] w-[2px] rounded-full bg-primary/80" />
                      ) : null}
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate text-[13px] text-text-primary">
                          {provider.label}
                        </span>
                        <StatusLed status={provider.hasKey ? 'ready' : 'stopped'} />
                      </div>
                      <div className="mt-1 flex items-center justify-between gap-2 font-mono text-[10px] text-text-muted">
                        <span className="uppercase tracking-wider">{provider.adapter}</span>
                        <span>
                          {provider.hasKey
                            ? provider.models.length > 0
                              ? `${provider.models.length} 个模型`
                              : '已配置'
                            : '未配置'}
                        </span>
                      </div>
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
        </div>

        {/* 详情 */}
        <div className="min-w-0 flex-1 overflow-y-auto p-3 @md:p-6">
          <div className="mx-auto w-full max-w-2xl">
            {selected ? (
              <ProviderDetail key={selected.id} provider={selected} />
            ) : (
              <div className="flex h-full items-center justify-center">
                <p className="text-xs text-text-muted">选择左侧供应商以配置</p>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

/**
 * 单个供应商的配置详情。
 *
 * `key={provider.id}` 由父组件传入，切换供应商时整体重挂载，
 * 因此各输入框的初始值只需读取一次。
 */
function ProviderDetail({ provider }: { provider: ProviderInfo }): JSX.Element {
  const refreshProviders = useAppStore((state) => state.refreshProviders)
  const notify = useAppStore((state) => state.notify)
  const saveSettings = useAppStore((state) => state.saveSettings)
  const settings = useAppStore((state) => state.settings)
  /** 新输入的 API Key；留空表示保持已保存的配置不变。 */
  const [apiKey, setApiKey] = useState('')
  /** 是否以明文显示刚输入的 Key（已保存的 Key 永远不会回显）。 */
  const [showKey, setShowKey] = useState(false)
  const [baseUrl, setBaseUrl] = useState(provider.baseUrl ?? '')
  const [modelDraft, setModelDraft] = useState(() => {
    const current = useAppStore.getState().settings
    // 保留保存的默认模型；开启自动最新版本时，在安全条件下升级。
    return (
      pickPreferredModelId(
        provider,
        current.defaultProviderId === provider.id ? current.defaultModel : null,
        current.autoLatestModel
      ) ??
      provider.models.find((model) => isChatModel(model))?.id ??
      ''
    )
  })
  /** 用户是否手动编辑过模型输入；未编辑时允许模型列表晚到后自动更新草稿。 */
  const [modelDirty, setModelDirty] = useState(false)
  /** 各按钮的进行中状态；互斥的保存/测试按钮会互相禁用。 */
  const [testing, setTesting] = useState(false)
  const [saving, setSaving] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [savingCaps, setSavingCaps] = useState(false)
  /** 能力标记的编辑草稿；保存后才写入主进程。 */
  const [capDraft, setCapDraft] = useState<Capability[]>([])
  /** 删除配置的二次确认态。 */
  const [confirmDelete, setConfirmDelete] = useState(false)
  /** 最近一次测试/保存的结果提示。 */
  const [result, setResult] = useState<ProviderTestResult | null>(null)
  const deleteTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  // 卸载时清理确认计时器。
  useEffect(() => {
    return () => {
      if (deleteTimer.current) clearTimeout(deleteTimer.current)
    }
  }, [])

  // 保存/删除/重置后让输入框与最新数据同步。
  useEffect(() => {
    setBaseUrl(provider.baseUrl ?? '')
  }, [provider.id, provider.baseUrl])

  // 模型列表可能晚于详情面板到达；用户未手动编辑时，按同一规则刷新草稿。
  useEffect(() => {
    if (modelDirty) return
    const current = useAppStore.getState().settings
    const next = pickPreferredModelId(
      provider,
      current.defaultProviderId === provider.id ? current.defaultModel : null,
      current.autoLatestModel
    )
    if (next && next !== modelDraft) setModelDraft(next)
  }, [
    provider,
    modelDraft,
    modelDirty,
    settings.autoLatestModel,
    settings.defaultModel,
    settings.defaultProviderId
  ])

  /** 该供应商是否为全局默认供应商。 */
  const isDefault = settings.defaultProviderId === provider.id
  const trimmedModel = modelDraft.trim()
  // 在进入侧车/探测之前，把粘贴的显示名解析成真实模型 ID。
  const resolvedModel = resolveModelId(trimmedModel, provider.models).id
  const normalizedBase = normalizeBaseUrl(baseUrl)
  /** 官方 DeepSeek 没有图片/视频生成接口；仅用于能力标记提示。 */
  const officialDeepSeek = isOfficialDeepSeekEndpoint({
    id: provider.id,
    baseUrl: normalizedBase,
    defaultBaseUrl: provider.defaultBaseUrl
  })
  const resolvedInfo = provider.models.find((item) => item.id === resolvedModel)
  /** 当前模型的有效能力（手动覆盖优先于自动推断）。 */
  const effectiveCaps = resolvedInfo?.capabilities ?? []
  /** 该模型的能力是否被用户手动覆盖过。 */
  const capsOverridden = Boolean(resolvedInfo?.capabilitiesOverridden)
  const capsKey = effectiveCaps.join(',')
  // 草稿以有效列表为基准，因此“未保存的修改”与“自动识别的标签”
  // 可以通过比较区分。
  const capsDirty =
    [...capDraft].sort().join(',') !== [...effectiveCaps].sort().join(',')

  // 选中的模型或其自动识别能力变化时，重新同步编辑草稿。
  useEffect(() => {
    setCapDraft(effectiveCaps)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [provider.id, resolvedModel, capsKey])

  /**
   * 测试连接：使用当前输入（或已保存配置）发起一次真实探测。
   *
   * 失败结果作为 `result` 展示，而不是抛错。
   */
  const test = async (): Promise<void> => {
    setTesting(true)
    setResult(null)
    try {
      const response = await window.api.providers.test({
        providerId: provider.id,
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
        baseUrl: normalizedBase ?? '',
        ...(resolvedModel ? { model: resolvedModel } : {})
      })
      setResult(response)
      if (response.ok) notify('success', response.message)
    } catch (error) {
      setResult({ ok: false, message: errorMessage(error) })
    } finally {
      setTesting(false)
    }
  }

  /** 保存配置（含空 Key 时沿用旧值），验证通过后设为默认供应商。 */
  const save = async (): Promise<void> => {
    setSaving(true)
    setResult(null)
    try {
      const response = await window.api.providers.setKey({
        providerId: provider.id,
        apiKey: apiKey.trim(),
        baseUrl: normalizedBase ?? '',
        ...(resolvedModel ? { model: resolvedModel } : {})
      })
      setResult(response)
      if (!response.ok) {
        notify('error', response.message)
        return
      }
      setApiKey('')
      // 用户手动输入/编辑的模型优先；否则在最新列表里按同一规则选，
      // 避免把自动选中的旧模型再次写回默认值。
      const candidates = response.models ?? provider.models
      const current = useAppStore.getState().settings
      const nextModel =
        (modelDirty ? resolvedModel : null) ||
        pickPreferredModelId(
          { models: candidates },
          current.defaultProviderId === provider.id ? current.defaultModel : null,
          current.autoLatestModel
        ) ||
        candidates.find((model) => isChatModel(model))?.id ||
        null
      if (nextModel && nextModel !== modelDraft.trim()) setModelDraft(nextModel)
      setModelDirty(false)
      await saveSettings({ defaultProviderId: provider.id, defaultModel: nextModel })
      await refreshProviders()
      notify('success', response.message)
    } catch (error) {
      notify('error', errorMessage(error))
    } finally {
      setSaving(false)
    }
  }

  /** 从供应商的 /models 端点刷新模型列表。 */
  const refreshModels = async (): Promise<void> => {
    setRefreshing(true)
    setResult(null)
    try {
      const models = await window.api.providers.refreshModels(provider.id)
      if (!modelDirty) {
        const current = useAppStore.getState().settings
        const model =
          pickPreferredModelId(
            { models },
            current.defaultProviderId === provider.id ? current.defaultModel : null,
            current.autoLatestModel
          ) ?? models.find((item) => isChatModel(item))?.id
        if (model) setModelDraft(model)
      }
      await refreshProviders()
      notify('success', `已加载 ${models.length} 个模型`)
    } catch (error) {
      notify('error', errorMessage(error))
    } finally {
      setRefreshing(false)
    }
  }

  /** 保存手动能力标记；传空数组表示恢复自动识别。 */
  const saveCapabilities = async (capabilities: Capability[]): Promise<void> => {
    if (!resolvedModel) return
    setSavingCaps(true)
    try {
      await window.api.providers.setCapabilities({
        providerId: provider.id,
        modelId: resolvedModel,
        capabilities
      })
      await refreshProviders()
      notify(
        'success',
        capabilities.length > 0 ? '已保存模型能力标记' : '已恢复自动识别'
      )
    } catch (error) {
      notify('error', errorMessage(error))
    } finally {
      setSavingCaps(false)
    }
  }

  /** 在草稿中切换某个能力标记。 */
  const toggleCapability = (tag: Capability): void => {
    setCapDraft((current) =>
      current.includes(tag) ? current.filter((item) => item !== tag) : [...current, tag]
    )
  }

  /** 删除已保存的配置；第一次点击只进入确认态，3 秒后自动取消。 */
  const removeKey = async (): Promise<void> => {
    if (!confirmDelete) {
      setConfirmDelete(true)
      if (deleteTimer.current) clearTimeout(deleteTimer.current)
      deleteTimer.current = setTimeout(() => setConfirmDelete(false), 3000)
      return
    }
    setConfirmDelete(false)
    try {
      await window.api.providers.deleteKey(provider.id)
      setApiKey('')
      setResult(null)
      await refreshProviders()
      notify('info', `已删除 ${provider.label} 的配置`)
    } catch (error) {
      notify('error', errorMessage(error))
    }
  }

  const models: ModelInfo[] = provider.models

  return (
    <GlassPanel className="animate-rise-in p-5">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h3 className="truncate text-base font-medium text-text-primary">
              {provider.label}
            </h3>
            {isDefault ? (
              <span className="rounded border border-primary/30 bg-primary/10 px-1.5 py-px font-mono text-[9px] uppercase tracking-wider text-primary">
                默认
              </span>
            ) : null}
          </div>
          <p className="mt-0.5 font-mono text-[10px] uppercase tracking-wider text-text-muted">
            {provider.adapter} · {provider.id}
          </p>
        </div>
        <div className="flex shrink-0 flex-col items-end gap-1">
          <StatusLed
            status={provider.hasKey ? 'ready' : 'stopped'}
            label={provider.hasKey ? '已配置' : '未配置'}
          />
          {provider.lastValidatedAt ? (
            <span className="font-mono text-[9px] text-text-muted">
              上次验证 {formatRelative(provider.lastValidatedAt)}
            </span>
          ) : null}
        </div>
      </div>

      <div className="mt-5 space-y-4">
        {/* API Key（本地供应商无需此项） */}
        {provider.requiresKey ? (
          <div>
            <label className={labelClass} htmlFor={`key-${provider.id}`}>
              API Key
            </label>
            <div className="relative">
              <input
                id={`key-${provider.id}`}
                type={showKey ? 'text' : 'password'}
                value={apiKey}
                onChange={(event) => setApiKey(event.target.value)}
                placeholder={
                  provider.hasKey ? '已保存配置，留空保持不变' : '粘贴供应商 API Key（可留空）'
                }
                autoComplete="off"
                spellCheck={false}
                className={cn(inputClass, 'pr-10 font-mono text-xs')}
              />
              <button
                type="button"
                onClick={() => setShowKey((value) => !value)}
                aria-label={showKey ? '隐藏 API Key' : '显示 API Key'}
                className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-text-muted transition-colors hover:text-text-secondary"
              >
                <Icon name={showKey ? 'eye-off' : 'eye'} className="size-4" />
              </button>
            </div>
            <p className={hintClass}>
              仅保存在本机，使用 Fernet 加密后写入本地数据库；界面与日志中不会出现明文。
              无需鉴权的本地/内网端点可留空；若已保存 Key 而想改用无鉴权端点，请先删除配置。
            </p>
          </div>
        ) : (
          <div className="rounded-lg border border-border bg-surface-0/60 px-3 py-2 text-[11px] leading-relaxed text-text-muted">
            该供应商为本地服务，无需 API Key。请确认本地服务地址可访问。
          </div>
        )}

        {/* 端点地址 */}
        <div>
          <label className={labelClass} htmlFor={`base-${provider.id}`}>
            Base URL
          </label>
          <input
            id={`base-${provider.id}`}
            value={baseUrl}
            onChange={(event) => setBaseUrl(event.target.value)}
            placeholder={provider.defaultBaseUrl ?? 'https://example.com/v1'}
            spellCheck={false}
            className={cn(inputClass, 'font-mono text-xs')}
          />
          <p className={hintClass}>
            {provider.defaultBaseUrl
              ? `留空使用默认地址：${provider.defaultBaseUrl}。`
              : '该供应商没有默认地址，必须填写 Base URL。'}
            可填写对应协议的中转/代理地址，也可以直接粘贴完整端点（会自动去掉
            /chat/completions 等后缀）。修改后 API Key 会发送到该地址，请只填写可信端点。
          </p>
        </div>

        {/* 默认模型 */}
        <div>
          <label className={labelClass} htmlFor={`model-${provider.id}`}>
            默认模型
          </label>
          <input
            id={`model-${provider.id}`}
            value={modelDraft}
            onChange={(event) => {
              setModelDraft(event.target.value)
              setModelDirty(true)
            }}
            list={`provider-models-${provider.id}`}
            placeholder="模型 ID，例如 gpt-4o-mini"
            spellCheck={false}
            className={cn(inputClass, 'font-mono text-xs')}
          />
          <datalist id={`provider-models-${provider.id}`}>
            {models.map((model) => (
              <option key={model.id} value={model.id}>
                {model.label ?? model.id}
              </option>
            ))}
          </datalist>
          <p className={hintClass}>
            可直接输入列表中不存在的模型 ID，保存时会实际探测。也可在下方「已发现模型」
            中点击「使用」快速填入，再点击“保存并验证”。保存后新会话将默认使用该供应商
            与模型；在对话顶栏也可以随时切换。
          </p>
        </div>

        {/* 模型能力标记 */}
        <div>
          <div className="flex items-center justify-between gap-2">
            <span className={`${labelClass} shrink-0`}>模型能力</span>
            <span className="min-w-0 truncate text-right font-mono text-[9px] text-text-muted">
              {resolvedModel || '未填写模型'}
              {capsOverridden
                ? ` · 已标记 ${effectiveCaps.length} 项${capsDirty ? '（未保存）' : ''}`
                : capsDirty
                  ? ' · 有未保存的标记'
                  : ' · 自动识别'}
            </span>
          </div>
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {CAPABILITY_TOGGLES.map((item) => {
              const active = capDraft.includes(item.tag)
              return (
                <button
                  key={item.tag}
                  type="button"
                  aria-pressed={active}
                  disabled={!resolvedModel || savingCaps}
                  onClick={() => toggleCapability(item.tag)}
                  className={cn(
                    'rounded-full border px-2.5 py-0.5 text-[10px] transition-colors disabled:opacity-55',
                    active
                      ? 'border-primary/40 bg-primary/15 text-text-primary'
                      : 'border-border-strong text-text-muted hover:border-border-strong hover:text-text-secondary'
                  )}
                >
                  {item.label}
                </button>
              )
            })}
          </div>
          {officialDeepSeek &&
          (capDraft.includes('image-gen') || capDraft.includes('video-gen')) ? (
            <p className="mt-1.5 rounded-lg border border-warning/30 bg-warning/[0.07] px-2.5 py-1.5 text-[10px] leading-relaxed text-warning">
              DeepSeek 官方 API 不提供图片/视频生成。此能力标记只对实现了生成接口的
              中转服务生效；使用官方地址时，生成请求仍会被拒绝。
            </p>
          ) : null}
          <p className={hintClass}>
            手动标记只影响 WeiAgent 对图片/视频输入与生成的校验，实际能力仍由供应商决定。
            清空后保存即恢复自动识别；未标记能力的未知模型会被放行，由供应商裁决。
          </p>
          <div className="mt-1.5 flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="ghost"
              disabled={!resolvedModel || savingCaps}
              onClick={() => void saveCapabilities(capDraft)}
            >
              <Icon name="check" className="size-3.5" />
              {savingCaps ? '保存中…' : '保存能力标记'}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={!resolvedModel || savingCaps || !capsOverridden}
              onClick={() => {
                setCapDraft([])
                void saveCapabilities([])
              }}
            >
              恢复自动识别
            </Button>
          </div>
        </div>

        {/* 测试/保存结果 */}
        {result ? (
          <div
            className={cn(
              'flex items-start gap-2 rounded-lg border px-3 py-2 text-[11px] leading-relaxed',
              result.ok
                ? 'border-success/30 bg-success/10 text-success'
                : 'border-danger/30 bg-danger/10 text-danger'
            )}
          >
            <Icon name={result.ok ? 'check' : 'alert'} className="mt-0.5 size-3.5 shrink-0" />
            <span>{result.message}</span>
          </div>
        ) : null}

        <div className="flex flex-wrap items-center gap-2">
          <Button variant="primary" onClick={() => void save()} disabled={saving || testing}>
            {saving ? '验证中…' : '保存并验证'}
          </Button>
          <Button variant="ghost" onClick={() => void test()} disabled={saving || testing}>
            {testing ? '测试中…' : '测试连接'}
          </Button>
          <Button
            variant="ghost"
            onClick={() => void refreshModels()}
            disabled={!provider.hasKey || refreshing || saving}
          >
            <Icon
              name="refresh"
              className={cn('size-3.5', refreshing && 'animate-spin')}
            />
            {refreshing ? '刷新中…' : '刷新模型'}
          </Button>
          {provider.requiresKey && provider.hasKey ? (
            <Button
              variant="danger"
              className="ml-auto"
              onClick={() => void removeKey()}
              disabled={saving || testing}
            >
              <Icon name={confirmDelete ? 'check' : 'trash'} className="size-3.5" />
              {confirmDelete ? '再次点击确认' : '删除配置'}
            </Button>
          ) : null}
        </div>

        {/* 已发现模型及能力标签（最多展示 24 个） */}
        {models.length > 0 ? (
          <div className="pt-1">
            <p className={labelClass}>已发现 {models.length} 个模型</p>
            <ul className="max-h-44 divide-y divide-border overflow-y-auto rounded-lg border border-border bg-surface-0/60">
              {models.slice(0, 24).map((model) => (
                <li
                  key={model.id}
                  className="flex items-center justify-between gap-3 px-2.5 py-1.5"
                >
                  <span className="truncate font-mono text-[10px] text-text-secondary">
                    {model.id}
                  </span>
                  <span className="flex shrink-0 items-center gap-1">
                    {model.capabilities
                      .filter((capability) => capability !== 'text')
                      .slice(0, 3)
                      .map((capability) => (
                        <span
                          key={capability}
                          className="rounded border border-border-strong px-1 py-px text-[9px] text-text-muted"
                        >
                          {CAPABILITY_LABEL[capability] ?? capability}
                        </span>
                      ))}
                    {isChatModel(model) ? (
                      <button
                        type="button"
                        title="使用该模型作为默认模型（需点击“保存并验证”生效）"
                        onClick={() => {
                          setModelDraft(model.id)
                          setModelDirty(true)
                        }}
                        className="rounded border border-border-strong px-1.5 py-px text-[9px] text-text-muted transition-colors hover:border-primary/40 hover:text-primary"
                      >
                        使用
                      </button>
                    ) : null}
                  </span>
                </li>
              ))}
            </ul>
            {models.length > 24 ? (
              <p className={hintClass}>仅显示前 24 个，完整列表可在对话顶栏输入模型 ID。</p>
            ) : null}
          </div>
        ) : (
          <p className={hintClass}>
            暂无模型列表。保存后将自动拉取；也可以直接在上方手写模型 ID，保存时会实际探测。
          </p>
        )}
      </div>
    </GlassPanel>
  )
}
