/**
 * 设置页：网络代理、系统提示与输入习惯。
 *
 * 表单采用本地草稿 + 显式保存：只有“保存设置”才会写入主进程，
 * 未保存修改可用“还原”丢弃。
 */
import { useEffect, useRef, useState, type JSX } from 'react'
import type { ReasoningEffort } from '@shared/domain/chat'
import type { ProxyMode } from '@shared/domain/settings'
import {
  describeGenerationParams,
  MAX_OUTPUT_OPTIONS,
  REASONING_OPTIONS,
  TEMPERATURE_OPTIONS
} from '@shared/lib/chat-params'
import { isChatModel, pickPreferredModelId } from '@shared/lib/model'
import {
  matchModelId,
  modelMayReadImages,
  resolveVisionTarget
} from '@shared/lib/vision-target'
import { ZOOM_MAX, ZOOM_MIN } from '@shared/lib/zoom'
import { cn, errorMessage } from '../../lib/format'
import { useAppStore } from '../../store/app.store'
import { useSkillsStore } from '../../store/skills.store'
import { Button } from '../../components/ui/Button'
import { GlassPanel } from '../../components/ui/GlassPanel'
import { Icon } from '../../components/ui/Icon'
import { hintClass, inputClass, labelClass } from '../../components/ui/form'

/** 代理模式选项。 */
const PROXY_OPTIONS: ReadonlyArray<{ value: ProxyMode; label: string; desc: string }> = [
  { value: 'system', label: '跟随系统', desc: '读取操作系统代理设置' },
  { value: 'direct', label: '直连', desc: '供应商请求不经过代理' },
  { value: 'custom', label: '自定义', desc: '手动指定 HTTP / SOCKS5 代理' }
]

/** 设置页。 */
export function SettingsView(): JSX.Element {
  const settings = useAppStore((state) => state.settings)
  const providers = useAppStore((state) => state.providers)
  const saveSettings = useAppStore((state) => state.saveSettings)
  const notify = useAppStore((state) => state.notify)
  const setView = useAppStore((state) => state.setView)
  /** 以下四项均为本地草稿，点击保存后才写回主进程。 */
  const [proxyMode, setProxyMode] = useState<ProxyMode>(settings.proxyMode)
  const [proxyUrl, setProxyUrl] = useState(settings.proxyUrl ?? '')
  const [systemPrompt, setSystemPrompt] = useState(settings.systemPrompt)
  const [useDefaultSystemPrompt, setUseDefaultSystemPrompt] = useState(
    settings.useDefaultSystemPrompt
  )
  // 生成参数草稿用字符串保存：空字符串表示“自动 / 供应商默认”，与 null 对应。
  const [temperature, setTemperature] = useState(
    settings.temperature === null ? '' : String(settings.temperature)
  )
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort | ''>(
    settings.reasoningEffort ?? ''
  )
  const [maxTokens, setMaxTokens] = useState(
    settings.maxTokens === null ? '' : String(settings.maxTokens)
  )
  const [autoLatestModel, setAutoLatestModel] = useState(settings.autoLatestModel)
  const [sendOnEnter, setSendOnEnter] = useState(settings.sendOnEnter)
  // 内置图像工具：供应商与模型都填写后才生效，清空即关闭。
  const [imageToolProviderId, setImageToolProviderId] = useState(
    settings.imageToolProviderId ?? ''
  )
  const [imageToolModel, setImageToolModel] = useState(settings.imageToolModel ?? '')
  // 图片识别工具：给 text-only 聊天模型转写图片，同样成对生效。
  const [visionToolProviderId, setVisionToolProviderId] = useState(
    settings.visionToolProviderId ?? ''
  )
  const [visionToolModel, setVisionToolModel] = useState(
    settings.visionToolModel ?? ''
  )
  const [saving, setSaving] = useState(false)
  /** 界面缩放百分比草稿；立即生效，不参与表单 dirty/还原。 */
  const [zoomPercent, setZoomPercent] = useState(
    Math.round(settings.uiScale * 100)
  )
  const zoomTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  // 技能不属于 AppSettings；这里读取独立 store，改动即时保存。
  const skills = useSkillsStore((state) => state.skills)
  const skillsLoaded = useSkillsStore((state) => state.loaded)
  const loadSkills = useSkillsStore((state) => state.load)
  const setSkillDefault = useSkillsStore((state) => state.setDefault)

  // 键盘/滚轮改变缩放后主进程会推送新值；同步滑块显示。
  useEffect(() => {
    setZoomPercent(Math.round(settings.uiScale * 100))
  }, [settings.uiScale])

  useEffect(() => {
    if (!skillsLoaded) void loadSkills()
  }, [skillsLoaded, loadSkills])

  /** 应用缩放：本地先响应，100ms 防抖后再写主进程，避免拖动时频繁写库。 */
  const changeZoom = (percent: number): void => {
    const next = Math.min(
      ZOOM_MAX * 100,
      Math.max(ZOOM_MIN * 100, Math.round(percent / 5) * 5)
    )
    setZoomPercent(next)
    if (zoomTimer.current !== null) clearTimeout(zoomTimer.current)
    zoomTimer.current = setTimeout(() => {
      void window.api.app.setZoom(next / 100).catch((error) => {
        useAppStore.getState().notify('error', errorMessage(error))
      })
    }, 100)
  }

  const defaultProvider = providers.find(
    (provider) => provider.id === settings.defaultProviderId
  )
  /** 已配置密钥、可用于图像工具的供应商。 */
  const imageToolProviders = providers.filter((provider) => provider.hasKey)
  /** 当前图像工具供应商下、被标记为可生成图片的模型。 */
  const imageToolModels =
    imageToolProviders
      .find((provider) => provider.id === imageToolProviderId)
      ?.models.filter((model) => model.capabilities.includes('image-gen')) ?? []
  /** 已配置密钥、可用于图片识别的供应商。 */
  const visionToolProviders = providers.filter((provider) => provider.hasKey)
  const visionToolProvider = visionToolProviders.find(
    (provider) => provider.id === visionToolProviderId
  )
  /** 当前识别工具供应商下、可能读图的聊天模型。 */
  const visionToolModels =
    visionToolProvider?.models.filter(
      (model) => isChatModel(model) && modelMayReadImages(model)
    ) ?? []
  /** 用户填写的可能是展示名；保存与预览都归一成模型 ID。 */
  const visionModelId = matchModelId(visionToolProvider, visionToolModel)
  const visionModelInfo = visionToolProvider?.models.find(
    (model) => model.id === visionModelId
  )
  const visionModelIsTextOnly = Boolean(
    visionModelInfo?.capabilities.includes('text-only')
  )
  const visionModelLacksVision = Boolean(
    visionModelInfo && !visionModelInfo.capabilities.includes('vision')
  )
  /** 按当前策略实际会使用的模型；用于显示自动升级后的结果。 */
  const effectiveModelId = defaultProvider
    ? pickPreferredModelId(defaultProvider, settings.defaultModel, autoLatestModel)
    : null
  /** 与服务端一致的视觉目标解析，用于“当前没有视觉模型”的提示。 */
  const settingsVision = resolveVisionTarget(providers, settings, {
    providerId: settings.defaultProviderId ?? '',
    model: settings.defaultModel ?? ''
  })
  const effectiveModel = defaultProvider?.models.find(
    (model) => model.id === effectiveModelId
  )
  /** 默认模型实际会收到的参数说明；与侧车 params.py 保持一致。 */
  const paramNote = describeGenerationParams(defaultProvider, effectiveModelId)
  const autoUpgraded = Boolean(
    settings.defaultModel &&
      effectiveModelId &&
      effectiveModelId !== settings.defaultModel
  )

  /** 是否存在未保存的修改。 */
  const dirty =
    proxyMode !== settings.proxyMode ||
    proxyUrl !== (settings.proxyUrl ?? '') ||
    systemPrompt !== settings.systemPrompt ||
    useDefaultSystemPrompt !== settings.useDefaultSystemPrompt ||
    temperature !== (settings.temperature === null ? '' : String(settings.temperature)) ||
    reasoningEffort !== (settings.reasoningEffort ?? '') ||
    maxTokens !== (settings.maxTokens === null ? '' : String(settings.maxTokens)) ||
    autoLatestModel !== settings.autoLatestModel ||
    sendOnEnter !== settings.sendOnEnter ||
    imageToolProviderId !== (settings.imageToolProviderId ?? '') ||
    imageToolModel !== (settings.imageToolModel ?? '') ||
    visionToolProviderId !== (settings.visionToolProviderId ?? '') ||
    visionToolModel !== (settings.visionToolModel ?? '')

  /** 丢弃本地修改，恢复为已保存的设置。 */
  const reset = (): void => {
    setProxyMode(settings.proxyMode)
    setProxyUrl(settings.proxyUrl ?? '')
    setSystemPrompt(settings.systemPrompt)
    setUseDefaultSystemPrompt(settings.useDefaultSystemPrompt)
    setTemperature(settings.temperature === null ? '' : String(settings.temperature))
    setReasoningEffort(settings.reasoningEffort ?? '')
    setMaxTokens(settings.maxTokens === null ? '' : String(settings.maxTokens))
    setAutoLatestModel(settings.autoLatestModel)
    setSendOnEnter(settings.sendOnEnter)
    setImageToolProviderId(settings.imageToolProviderId ?? '')
    setImageToolModel(settings.imageToolModel ?? '')
    setVisionToolProviderId(settings.visionToolProviderId ?? '')
    setVisionToolModel(settings.visionToolModel ?? '')
  }

  /**
   * 保存设置。
   *
   * 自定义代理在本地做一次格式与协议校验，避免把无效地址交给侧车；
   * 主进程仍会再次校验。
   */
  const save = async (): Promise<void> => {
    const customUrl = proxyUrl.trim()
    if (proxyMode === 'custom' && !customUrl) {
      notify('error', '自定义代理需要填写代理地址')
      return
    }
    if (proxyMode === 'custom') {
      try {
        const parsed = new URL(customUrl)
        if (!['http:', 'https:', 'socks5:', 'socks5h:'].includes(parsed.protocol)) {
          notify('error', '代理地址仅支持 http / https / socks5')
          return
        }
      } catch {
        notify('error', '代理地址格式不正确，例如 http://127.0.0.1:9981')
        return
      }
    }
    // 两类工具都需要供应商与模型成对出现；只填一半会让设置处于无效状态。
    const imageModel = imageToolModel.trim()
    if (Boolean(imageToolProviderId) !== Boolean(imageModel)) {
      notify('error', '图像工具需要同时选择供应商和模型，或都留空以关闭')
      return
    }
    const visionModel = visionToolModel.trim()
    if (Boolean(visionToolProviderId) !== Boolean(visionModel)) {
      notify('error', '图片识别工具需要同时选择供应商和模型，或都留空以关闭')
      return
    }
    setSaving(true)
    try {
      const saved = await saveSettings({
        proxyMode,
        proxyUrl: customUrl || null,
        systemPrompt,
        useDefaultSystemPrompt,
        temperature: temperature === '' ? null : Number(temperature),
        reasoningEffort: reasoningEffort === '' ? null : reasoningEffort,
        maxTokens: maxTokens === '' ? null : Number(maxTokens),
        autoLatestModel,
        sendOnEnter,
        imageToolProviderId: imageToolProviderId || null,
        imageToolModel: imageModel || null,
        visionToolProviderId: visionToolProviderId || null,
        // 展示名（如 DeepSeek-V4.1-Flash）需要保存为真实模型 ID。
        visionToolModel: visionModel
          ? (matchModelId(visionToolProvider, visionModel) ?? visionModel)
          : null
      })
      if (saved) notify('success', '设置已保存')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="flex min-h-16 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2 @md:px-6">
        <div className="min-w-0">
          <h2 className="text-sm font-medium text-text-primary">设置</h2>
          <p className="mt-0.5 text-[11px] text-text-muted">
            网络代理、系统提示、生成参数、界面缩放与输入习惯。所有设置仅保存在本机。
          </p>
        </div>
        <Button
          variant="primary"
          size="sm"
          className="shrink-0"
          disabled={!dirty || saving}
          onClick={() => void save()}
        >
          {saving ? '保存中…' : '保存设置'}
        </Button>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-4 @md:px-6 @md:py-6">
        <div className="mx-auto w-full max-w-2xl space-y-4">
          {/* 网络代理 */}
          <GlassPanel className="p-5">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 className="text-sm font-medium text-text-primary">网络代理</h3>
                <p className="mt-0.5 text-[11px] text-text-muted">
                  OpenAI / Gemini 等供应商在部分网络下需要代理。本地服务会按此设置连接供应商。
                </p>
              </div>
              <Icon name="server" className="mt-0.5 size-4 text-primary" />
            </div>

            <div className="mt-4 grid grid-cols-1 gap-2 @2xl:grid-cols-3">
              {PROXY_OPTIONS.map((option) => {
                const active = proxyMode === option.value
                return (
                  <button
                    key={option.value}
                    type="button"
                    onClick={() => setProxyMode(option.value)}
                    className={cn(
                      'rounded-xl border p-3 text-left transition-colors',
                      active
                        ? 'border-primary/40 bg-primary/10'
                        : 'border-border bg-surface-0/60 hover:border-border-strong hover:bg-surface-1/60'
                    )}
                  >
                    <span className="flex items-center gap-1.5 text-xs text-text-primary">
                      <span
                        className={cn(
                          'size-1.5 rounded-full',
                          active ? 'bg-primary' : 'bg-text-muted'
                        )}
                      />
                      {option.label}
                    </span>
                    <span className="mt-1 block text-[10px] leading-relaxed text-text-muted">
                      {option.desc}
                    </span>
                  </button>
                )
              })}
            </div>

            {proxyMode === 'system' ? (
              <p className={hintClass}>
                启动时会读取系统代理，并按供应商域名动态解析；切换网络后请重试连接。
              </p>
            ) : null}

            {proxyMode === 'custom' ? (
              <div className="mt-4">
                <label className={labelClass} htmlFor="proxy-url">
                  代理地址
                </label>
                <input
                  id="proxy-url"
                  value={proxyUrl}
                  onChange={(event) => setProxyUrl(event.target.value)}
                  placeholder="http://127.0.0.1:9981"
                  spellCheck={false}
                  className={cn(inputClass, 'font-mono text-xs')}
                />
                <p className={hintClass}>
                  支持 http://、https://、socks5://。留空不会被保存为自定义代理。
                </p>
              </div>
            ) : null}
          </GlassPanel>

          {/* 界面缩放：立即生效，不进入表单保存/还原 */}
          <GlassPanel className="p-5">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0">
                <h3 className="text-sm font-medium text-text-primary">界面缩放</h3>
                <p className="mt-0.5 text-[11px] text-text-muted">
                  缩放整个界面；快捷键 ⌘/Ctrl + + / - / 0。缩放会立即保存，下次启动自动恢复。
                </p>
              </div>
              <span className="font-mono text-sm text-cyan">{zoomPercent}%</span>
            </div>
            <div className="mt-4 flex flex-wrap items-center gap-3">
              <input
                type="range"
                min={ZOOM_MIN * 100}
                max={ZOOM_MAX * 100}
                step={5}
                value={zoomPercent}
                onChange={(event) => changeZoom(Number(event.target.value))}
                aria-label="界面缩放"
                className="h-2 min-w-0 flex-1 cursor-pointer accent-primary"
              />
              <Button variant="subtle" size="sm" onClick={() => changeZoom(100)}>
                重置 100%
              </Button>
            </div>
          </GlassPanel>

          {/* 系统提示 */}
          <GlassPanel className="p-5">
            <h3 className="text-sm font-medium text-text-primary">系统提示</h3>
            <p className="mt-0.5 text-[11px] text-text-muted">
              会作为 system 消息附加到每次对话开头，用于设定回答风格与边界。
            </p>

            <div className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-surface-0/60 px-3 py-2.5">
              <div>
                <p className="text-xs text-text-secondary">启用内置助手设定（推荐）</p>
                <p className="mt-0.5 text-[10px] leading-relaxed text-text-muted">
                  内置设定会要求模型准确作答、默认使用中文、合理使用 Markdown，并优先利用附件内容。
                </p>
              </div>
              <Switch
                checked={useDefaultSystemPrompt}
                label="启用内置助手设定"
                onChange={() => setUseDefaultSystemPrompt((value) => !value)}
              />
            </div>

            <div className="mt-3">
              <label className={labelClass} htmlFor="system-prompt">
                自定义补充提示词
              </label>
              <textarea
                id="system-prompt"
                value={systemPrompt}
                onChange={(event) => setSystemPrompt(event.target.value)}
                rows={5}
                maxLength={20_000}
                placeholder="例如：你是一位严谨的中文技术助手，回答先给结论，再给必要细节。"
                className={cn(inputClass, 'resize-y leading-relaxed')}
              />
            </div>
            <p className={hintClass}>
              {systemPrompt.length} / 20000 字符
              {useDefaultSystemPrompt ? '；保存后与内置设定拼接使用' : '；内置设定已关闭，仅使用此处内容'}
            </p>
          </GlassPanel>

          {/* AI 技能 */}
          <GlassPanel className="p-5">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 className="text-sm font-medium text-text-primary">AI 技能</h3>
                <p className="mt-0.5 text-[11px] leading-relaxed text-text-muted">
                  把可复用的规则与工具偏好保存为技能；在对话输入框上方勾选启用，
                  勾选「默认」后新对话会自动带上。
                </p>
              </div>
              <Icon name="sparkle" className="size-4 text-primary" />
            </div>

            {skills.length > 0 ? (
              <div className="mt-3 space-y-1.5">
                {skills.slice(0, 6).map((skill) => (
                  <div
                    key={skill.id}
                    className="flex items-center justify-between gap-2 rounded-lg border border-border bg-surface-0/60 px-3 py-2"
                  >
                    <div className="min-w-0">
                      <p className="truncate text-xs text-text-secondary">
                        {skill.name}
                      </p>
                      {skill.description ? (
                        <p className="truncate text-[10px] text-text-muted">
                          {skill.description}
                        </p>
                      ) : null}
                    </div>
                    <label className="flex shrink-0 items-center gap-1.5 text-[10px] text-text-muted">
                      默认
                      <input
                        type="checkbox"
                        checked={skill.enabledByDefault}
                        onChange={(event) =>
                          void setSkillDefault(skill.id, event.target.checked)
                        }
                        className="accent-primary"
                      />
                    </label>
                  </div>
                ))}
                {skills.length > 6 ? (
                  <p className="px-1 text-[10px] text-text-muted">
                    还有 {skills.length - 6} 个技能，请在技能页管理。
                  </p>
                ) : null}
              </div>
            ) : (
              <p className="mt-3 rounded-lg border border-dashed border-border px-3 py-4 text-center text-[11px] text-text-muted">
                还没有技能。点击「管理技能」创建，或直接在对话里说「帮我创建一个技能……」。
              </p>
            )}

            <div className="mt-3 flex flex-wrap gap-2">
              <Button
                variant="primary"
                size="sm"
                onClick={() => setView('skills')}
              >
                管理技能
              </Button>
              <Button variant="ghost" size="sm" onClick={() => setView('skills')}>
                新建技能
              </Button>
            </div>
          </GlassPanel>

          {/* 图像生成工具 */}
          <GlassPanel className="p-5">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 className="text-sm font-medium text-text-primary">图像生成工具</h3>
                <p className="mt-0.5 text-[11px] leading-relaxed text-text-muted">
                  指定一个专门用于画图的供应商与模型。配置后，聊天模型可以在对话中自动调用它
                  生成图片；聊天模型本身无需支持生图。供应商与模型都留空即关闭。
                </p>
              </div>
              <Icon name="image" className="mt-0.5 size-4 text-primary" />
            </div>

            <div className="mt-4 grid gap-3 @2xl:grid-cols-2">
              <div>
                <label className={labelClass} htmlFor="image-tool-provider">
                  供应商
                </label>
                <select
                  id="image-tool-provider"
                  value={imageToolProviderId}
                  onChange={(event) => {
                    // 换供应商后旧模型 ID 不再适用，直接清空避免误配。
                    setImageToolProviderId(event.target.value)
                    setImageToolModel('')
                  }}
                  className={cn(inputClass, 'text-xs')}
                >
                  <option value="" className="bg-field">
                    不启用
                  </option>
                  {imageToolProviders.map((provider) => (
                    <option key={provider.id} value={provider.id} className="bg-field">
                      {provider.label}
                    </option>
                  ))}
                </select>
                <p className={hintClass}>只列出已配置密钥的供应商。</p>
              </div>

              <div>
                <label className={labelClass} htmlFor="image-tool-model">
                  模型
                </label>
                <input
                  id="image-tool-model"
                  list="image-tool-model-options"
                  value={imageToolModel}
                  onChange={(event) => setImageToolModel(event.target.value)}
                  placeholder="例如 gpt-image-1"
                  spellCheck={false}
                  disabled={!imageToolProviderId}
                  className={cn(inputClass, 'font-mono text-xs disabled:opacity-50')}
                />
                <datalist id="image-tool-model-options">
                  {imageToolModels.map((model) => (
                    <option key={model.id} value={model.id} />
                  ))}
                </datalist>
                <p className={hintClass}>
                  {imageToolModels.length > 0
                    ? '列出的是被标记为可生成图片的模型；也可手动填写中转服务支持的模型 ID。'
                    : '该供应商暂无被标记的生图模型，可直接填写模型 ID（或在供应商页标记能力）。'}
                </p>
              </div>
            </div>
          </GlassPanel>

          {/* 图片识别工具 */}
          <GlassPanel className="p-5">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 className="text-sm font-medium text-text-primary">图片识别工具</h3>
                <p className="mt-0.5 text-[11px] leading-relaxed text-text-muted">
                  指定一个视觉模型，用于工作台参考图与画布图片识别，也可给纯文本聊天模型转写图片。
                  工作台留空时会自动选择已配置的视觉模型；聊天附件转写仍需在此手动指定。
                  供应商与模型成对填写才生效。
                </p>
              </div>
              <Icon name="sparkle" className="mt-0.5 size-4 text-primary" />
            </div>

            {!visionToolProviderId &&
            !visionToolModel &&
            !settingsVision.target ? (
              <p className="mt-3 rounded-lg border border-warning/25 bg-warning/[0.07] px-2.5 py-2 text-[10px] leading-relaxed text-warning">
                当前没有可用的视觉模型。请先在「供应商」页配置 OpenAI / Gemini /
                Qwen-VL / GLM-4V 等支持读图的 Key，并刷新模型列表；否则参考图与画布图片无法识别。
              </p>
            ) : null}

            <div className="mt-4 grid gap-3 @2xl:grid-cols-2">
              <div>
                <label className={labelClass} htmlFor="vision-tool-provider">
                  供应商
                </label>
                <select
                  id="vision-tool-provider"
                  value={visionToolProviderId}
                  onChange={(event) => {
                    // 换供应商后旧模型 ID 不再适用，直接清空避免误配。
                    setVisionToolProviderId(event.target.value)
                    setVisionToolModel('')
                  }}
                  className={cn(inputClass, 'text-xs')}
                >
                  <option value="" className="bg-field">
                    不启用
                  </option>
                  {visionToolProviders.map((provider) => (
                    <option key={provider.id} value={provider.id} className="bg-field">
                      {provider.label}
                    </option>
                  ))}
                </select>
                <p className={hintClass}>只列出已配置密钥的供应商。</p>
              </div>

              <div>
                <label className={labelClass} htmlFor="vision-tool-model">
                  模型
                </label>
                <input
                  id="vision-tool-model"
                  list="vision-tool-model-options"
                  value={visionToolModel}
                  onChange={(event) => setVisionToolModel(event.target.value)}
                  placeholder="例如 gpt-4o"
                  spellCheck={false}
                  disabled={!visionToolProviderId}
                  className={cn(inputClass, 'font-mono text-xs disabled:opacity-50')}
                />
                <datalist id="vision-tool-model-options">
                  {visionToolModels.map((model) => (
                    <option key={model.id} value={model.id} />
                  ))}
                </datalist>
                <p className={hintClass}>
                  {visionToolModels.length > 0
                    ? '列出的是未被标记为纯文本的聊天模型；也可手动填写中转服务支持的模型 ID。'
                    : '该供应商暂无可用聊天模型，可直接填写模型 ID（或在供应商页标记能力）。'}
                  {visionModelId && visionModelId !== visionToolModel.trim()
                    ? ` 保存时将使用模型 ID：${visionModelId}。`
                    : ''}
                </p>
                {visionModelIsTextOnly ? (
                  <p className="mt-1.5 rounded border border-warning/25 bg-warning/[0.07] px-2 py-1.5 text-[10px] leading-relaxed text-warning">
                    该模型被标记为纯文本，无法读取图片；工作台会自动改用其它可用模型。
                  </p>
                ) : visionModelLacksVision ? (
                  <p className="mt-1.5 rounded border border-warning/25 bg-warning/[0.07] px-2 py-1.5 text-[10px] leading-relaxed text-warning">
                    该模型未声明视觉能力，将按原样发送图片；若上游拒绝，请改用支持视觉的模型。
                  </p>
                ) : null}
              </div>
            </div>

            <p className={hintClass}>
              识别会产生一次视觉模型调用费用；结果仅缓存在本进程内，重启后首次发送会重新识别。
              若某个模型其实不能看图却未被标记，请到供应商页为它勾选「仅文本」。
            </p>
          </GlassPanel>

          {/* 生成参数默认值 */}
          <GlassPanel className="p-5">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 className="text-sm font-medium text-text-primary">生成参数默认值</h3>
                <p className="mt-0.5 text-[11px] leading-relaxed text-text-muted">
                  新消息默认使用的温度、推理强度与最大输出；“自动”表示使用供应商/模型默认值；
                  部分供应商（如 Anthropic）的输出上限为必填，会自动发送模型默认上限。
                </p>
              </div>
              <Icon name="sliders" className="mt-0.5 size-4 text-primary" />
            </div>

            <div className="mt-4 grid gap-3 @2xl:grid-cols-3">
              <div>
                <label className={labelClass} htmlFor="default-temperature">
                  温度
                </label>
                <select
                  id="default-temperature"
                  value={temperature}
                  onChange={(event) => setTemperature(event.target.value)}
                  className={cn(inputClass, 'text-xs')}
                >
                  <option value="" className="bg-field">
                    自动（供应商默认）
                  </option>
                  {TEMPERATURE_OPTIONS.map((option) => (
                    <option
                      key={option.value}
                      value={String(option.value)}
                      className="bg-field"
                    >
                      {option.label}
                    </option>
                  ))}
                </select>
                <p className={hintClass}>
                  越低越确定，越高越发散；推理模型、Anthropic 与 DeepSeek 思考模式不会使用此值。
                </p>
              </div>

              <div>
                <label className={labelClass} htmlFor="default-reasoning-effort">
                  推理强度
                </label>
                <select
                  id="default-reasoning-effort"
                  value={reasoningEffort}
                  onChange={(event) =>
                    setReasoningEffort(event.target.value as ReasoningEffort | '')
                  }
                  className={cn(inputClass, 'text-xs')}
                >
                  <option value="" className="bg-field">
                    自动（供应商默认）
                  </option>
                  {REASONING_OPTIONS.map((option) => (
                    <option key={option.value} value={option.value} className="bg-field">
                      {option.label}
                    </option>
                  ))}
                </select>
                <p className={hintClass}>
                  DeepSeek、OpenAI 推理模型、Claude 与 Gemini 2.5+ 会发送；
                  其他兼容端点可能忽略。越高思考越深，耗时与用量也越大。
                </p>
              </div>

              <div>
                <label className={labelClass} htmlFor="default-max-tokens">
                  最大输出
                </label>
                <select
                  id="default-max-tokens"
                  value={maxTokens}
                  onChange={(event) => setMaxTokens(event.target.value)}
                  className={cn(inputClass, 'text-xs')}
                >
                  <option value="" className="bg-field">
                    自动（供应商默认）
                  </option>
                  {MAX_OUTPUT_OPTIONS.map((option) => (
                    <option
                      key={option.value}
                      value={String(option.value)}
                      className="bg-field"
                    >
                      {option.label} tokens
                    </option>
                  ))}
                </select>
                <p className={hintClass}>
                  限制单次回复长度；超出模型上限时由供应商自动截断；
                  DeepSeek 的思考 token 也计入此上限。
                </p>
              </div>
            </div>

            <p className={hintClass}>
              {defaultProvider && effectiveModelId
                ? `按当前默认模型：${
                    paramNote ?? '参数按供应商默认值发送。'
                  }`
                : '选择默认模型后，这里会显示该模型实际会收到的参数。'}
            </p>

            <p className={hintClass}>
              这些默认值可在输入区「参数」面板中临时覆盖，覆盖仅对当前对话生效。
            </p>
          </GlassPanel>

          {/* 输入习惯与默认模型 */}
          <GlassPanel className="p-5">
            <h3 className="text-sm font-medium text-text-primary">输入与默认模型</h3>

            <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-surface-0/60 px-3 py-2.5">
              <div>
                <p className="text-xs text-text-secondary">按 Enter 直接发送</p>
                <p className="mt-0.5 text-[10px] text-text-muted">
                  关闭后 Enter 换行，使用 ⌘/Ctrl + Enter 发送
                </p>
              </div>
              <Switch
                checked={sendOnEnter}
                label="按 Enter 直接发送"
                onChange={() => setSendOnEnter((value) => !value)}
              />
            </div>

            <div className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-surface-0/60 px-3 py-2.5">
              <div>
                <p className="text-xs text-text-secondary">自动使用最新模型版本</p>
                <p className="mt-0.5 text-[10px] leading-relaxed text-text-muted">
                  新会话在同一供应商内选择更高的兼容版本；不会把 Pro / Opus 等高端型号
                  自动降为 Flash / Mini 等轻量型号，并保留手动标记的视觉与生成能力。
                  关闭后沿用上次选择。
                </p>
              </div>
              <Switch
                checked={autoLatestModel}
                label="自动使用最新模型版本"
                onChange={() => setAutoLatestModel((value) => !value)}
              />
            </div>

            <div className="mt-3 flex items-center justify-between gap-3 rounded-lg border border-border bg-surface-0/60 px-3 py-2.5">
              <div className="min-w-0">
                <p className="text-xs text-text-secondary">默认供应商</p>
                <p className="mt-0.5 truncate font-mono text-[10px] text-text-muted">
                  {defaultProvider
                    ? `${defaultProvider.label} · ${
                        effectiveModel?.label ??
                        effectiveModelId ??
                        '自动选择（推荐）'
                      }${autoUpgraded ? '（自动选择最新版本）' : ''}`
                    : '尚未配置'}
                </p>
              </div>
              <Button variant="ghost" size="sm" onClick={() => setView('providers')}>
                去配置
              </Button>
            </div>
          </GlassPanel>

          <div className="flex items-center justify-between px-1 pb-2">
            <p className="text-[10px] text-text-muted">
              {dirty ? '有未保存的修改' : '所有设置已同步'}
            </p>
            <Button variant="subtle" size="sm" onClick={reset} disabled={!dirty || saving}>
              还原
            </Button>
          </div>
        </div>
      </div>
    </div>
  )
}

/** 开关控件：用于布尔设置项。 */
function Switch({
  checked,
  label,
  onChange
}: {
  /** 当前是否开启。 */
  checked: boolean
  /** 无障碍标签。 */
  label: string
  /** 点击切换回调。 */
  onChange: () => void
}): JSX.Element {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      onClick={onChange}
      className={cn(
        'relative h-5 w-9 shrink-0 rounded-full border transition-colors',
        checked ? 'border-primary/50 bg-primary/70' : 'border-border-strong bg-surface-2'
      )}
    >
      <span
        className={cn(
          'absolute top-0.5 size-3.5 rounded-full bg-white transition-transform',
          checked ? 'translate-x-[18px]' : 'translate-x-0.5'
        )}
      />
    </button>
  )
}
