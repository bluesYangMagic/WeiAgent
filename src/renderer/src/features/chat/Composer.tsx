/**
 * 底部输入区：对话/图片/视频三种模式，附件托盘与生成参数。
 *
 * 这里是发送前的第一道能力校验；真正的约束仍由 chat store 与侧车执行，
 * 本组件只负责提示、禁用按钮并提供“换模型”快捷入口。
 */
import {
  useEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type JSX,
  type KeyboardEvent
} from 'react'
import type { AttachmentKind, AttachmentMeta } from '@shared/domain/attachment'
import type { ReasoningEffort } from '@shared/domain/chat'
import type { GenerationKind } from '@shared/domain/generation'
import {
  attachmentKindSupported,
  generationSupport,
  suggestGenerationModelsAcross,
  suggestModelsAcross,
  suggestModelsFor,
  unknownCapabilityWarning,
  unsupportedAttachmentKinds,
  type ModelSuggestion
} from '@shared/lib/capabilities'
import { isChatModel } from '@shared/lib/model'
import { isOfficialDeepSeekEndpoint } from '@shared/lib/url'
import {
  describeGenerationParams,
  followSettingsLabel,
  generationParamSupport,
  temperatureLabel,
  maxTokensLabel,
  reasoningLabel,
  MAX_OUTPUT_OPTIONS,
  REASONING_OPTIONS,
  TEMPERATURE_OPTIONS
} from '@shared/lib/chat-params'
import { cn } from '../../lib/format'
import { useAppStore } from '../../store/app.store'
import { useChatStore, type ComposerMode } from '../../store/chat.store'
import { Button } from '../../components/ui/Button'
import { Icon, type IconName } from '../../components/ui/Icon'
import { AttachmentChip } from './AttachmentChip'
import { SkillBar } from './SkillBar'

/** 输入框自增高的上限（像素），超过后内部滚动。 */
const MAX_TEXTAREA_HEIGHT = 200
/** 图片生成可选尺寸；`auto` 交给供应商决定。 */
const IMAGE_SIZES = ['auto', '1024x1024', '1792x1024', '1024x1792'] as const
/** 视频生成可选画幅。 */
const VIDEO_SIZES = ['1280x720', '720x1280'] as const
/** 视频生成可选时长（秒）。 */
const VIDEO_DURATIONS = [4, 8, 12] as const
/** 附件类型的中文名。 */
const KIND_LABEL: Record<AttachmentKind, string> = {
  image: '图片',
  document: '文档',
  video: '视频'
}
/** 输入区模式切换项。 */
const MODES: { value: ComposerMode; label: string; icon: IconName }[] = [
  { value: 'chat', label: '对话', icon: 'sparkle' },
  { value: 'image', label: '图片', icon: 'image' },
  { value: 'video', label: '视频', icon: 'film' }
]

/** 输入区组件。 */
export function Composer(): JSX.Element {
  const draft = useChatStore((state) => state.draft)
  const setDraft = useChatStore((state) => state.setDraft)
  const tray = useChatStore((state) => state.tray)
  const pending = useChatStore((state) => state.pending)
  const picking = useChatStore((state) => state.picking)
  const removeAttachment = useChatStore((state) => state.removeAttachment)
  const composerMode = useChatStore((state) => state.composerMode)
  const setComposerMode = useChatStore((state) => state.setComposerMode)
  const generation = useChatStore((state) => state.generation)
  const sendOnEnter = useAppStore((state) => state.settings.sendOnEnter)
  const settings = useAppStore((state) => state.settings)
  const composerOptions = useChatStore((state) => state.composerOptions)
  const setComposerOptions = useChatStore((state) => state.setComposerOptions)
  const providers = useAppStore((state) => state.providers)
  const conversation = useChatStore(
    (state) => state.conversations.find((item) => item.id === state.activeId) ?? null
  )
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  /** 图片生成尺寸（仅图片模式使用）。 */
  const [imageSize, setImageSize] = useState<string>('auto')
  /** 视频画幅（仅视频模式使用）。 */
  const [videoSize, setVideoSize] = useState<string>('1280x720')
  /** 视频时长，单位秒（仅视频模式使用）。 */
  const [videoDuration, setVideoDuration] = useState<number>(4)
  /** 是否展开对话参数面板（温度 / 推理强度 / 最大输出）。 */
  const [showParams, setShowParams] = useState(false)

  // 根据内容行数自增高，超过上限后固定高度并允许内部滚动。
  useEffect(() => {
    const element = textareaRef.current
    if (!element) return
    element.style.height = 'auto'
    element.style.height = `${Math.min(element.scrollHeight, MAX_TEXTAREA_HEIGHT)}px`
  }, [draft])

  const provider = providers.find((item) => item.id === conversation?.providerId)
  const model = provider?.models.find((item) => item.id === conversation?.model)
  /** 是否为生成模式（图片/视频）。 */
  const generating = composerMode !== 'chat'
  /** 当前生成模式对应的生成类型。 */
  const kind: GenerationKind = composerMode === 'video' ? 'video' : 'image'
  const genSupport = generationSupport(model?.capabilities, kind)
  /** 官方 DeepSeek 没有图片/视频生成接口；手动能力标记也不能绕过。 */
  const officialDeepSeek = Boolean(
    conversation &&
      isOfficialDeepSeekEndpoint({
        id: conversation.providerId,
        baseUrl: provider?.baseUrl,
        defaultBaseUrl: provider?.defaultBaseUrl ?? null
      })
  )
  const endpointBlocked = generating && officialDeepSeek
  /** 模型或端点明确不支持该生成能力时禁用生成。 */
  const genBlocked = endpointBlocked || (!genSupport.ok && !genSupport.unknown)

  const sameProviderSuggestions = endpointBlocked
    ? []
    : suggestModelsFor(provider, kind)
  const useCrossProvider =
    endpointBlocked || sameProviderSuggestions.length === 0
  const crossProviderSuggestions = useCrossProvider
    ? suggestGenerationModelsAcross(providers, kind)
    : []
  /** 统一成一种按钮结构，避免同供应商/跨供应商两套渲染逻辑。 */
  const genSuggestionButtons = useCrossProvider
    ? crossProviderSuggestions.map((suggestion) => ({
        key: `${suggestion.providerId}:${suggestion.model.id}`,
        providerId: suggestion.providerId,
        modelId: suggestion.model.id,
        label: `${suggestion.providerLabel} · ${suggestion.model.id}`,
        title: `切换到 ${suggestion.providerLabel} · ${suggestion.model.id}`
      }))
    : provider
      ? sameProviderSuggestions.map((item) => ({
          key: item.id,
          providerId: provider.id,
          modelId: item.id,
          label: item.id,
          title: `切换到 ${provider.label} · ${item.id}`
        }))
      : []
  const crossHasNonChatModel =
    useCrossProvider &&
    crossProviderSuggestions.some((suggestion) => !isChatModel(suggestion.model))
  // 上传始终允许；不兼容在这里提示，并在 store 中再次拦截，
  // 确保发送时不会静默丢弃媒体。
  // 配置图片识别工具后，纯文本模型也能接收图片（由侧车转写为文字）。
  const imageFallback = Boolean(
    settings.visionToolProviderId && settings.visionToolModel
  )
  const incompatibleKinds = unsupportedAttachmentKinds(tray, model?.capabilities, {
    imageFallback
  })
  const incompatibleLabel = incompatibleKinds
    .map((item) => KIND_LABEL[item])
    .join('和')
  /** 可切换到支持当前附件的模型（跨供应商去重）。 */
  const switchSuggestions: ModelSuggestion[] = []
  for (const item of incompatibleKinds) {
    if (item === 'document') continue
    for (const suggestion of suggestModelsAcross(providers, item, 4)) {
      const already = switchSuggestions.some(
        (existing) =>
          existing.providerId === suggestion.providerId &&
          existing.model.id === suggestion.model.id
      )
      if (!already) switchSuggestions.push(suggestion)
    }
  }
  /** 输入区是否覆盖了任意生成参数；用于按钮上的高亮点。 */
  const hasParamOverrides = Object.keys(composerOptions).length > 0
  /** 三组参数的下拉值；空字符串统一表示“跟随设置”。 */
  const temperatureValue =
    composerOptions.temperature === undefined ? '' : String(composerOptions.temperature)
  const reasoningValue = composerOptions.reasoningEffort ?? ''
  const maxTokensValue =
    composerOptions.maxTokens === undefined ? '' : String(composerOptions.maxTokens)

  /** 本次实际生效的参数：输入区覆盖优先，否则使用设置默认值。 */
  const effectiveTemperature = composerOptions.temperature ?? settings.temperature
  const effectiveReasoning = composerOptions.reasoningEffort ?? settings.reasoningEffort
  const effectiveMaxTokens = composerOptions.maxTokens ?? settings.maxTokens
  /** 供应商/模型对参数的实际支持情况；与侧车 params.py 保持一致。 */
  const paramSupport = generationParamSupport(provider, conversation?.model)
  const paramNote = describeGenerationParams(provider, conversation?.model)
  /** 输入区展示的“本次使用”摘要；只在实际不发送时标记。 */
  const effectiveParamsLabel = [
    `温度 ${temperatureLabel(effectiveTemperature)}${
      effectiveTemperature !== null && paramSupport.temperature === 'ignored'
        ? '（不会发送）'
        : ''
    }`,
    `推理强度 ${reasoningLabel(effectiveReasoning)}${
      effectiveReasoning !== null && paramSupport.reasoningEffort === 'ignored'
        ? '（不会发送）'
        : ''
    }`,
    `最大输出 ${maxTokensLabel(effectiveMaxTokens)}`
  ].join(' · ')
  /** 下拉选项：首项“跟随设置”会显示当前全局默认值。 */
  const temperatureOptions = [
    { value: '', label: followSettingsLabel(temperatureLabel(settings.temperature)) },
    ...TEMPERATURE_OPTIONS.map((option) => ({
      value: String(option.value),
      label: option.label
    }))
  ]
  const reasoningOptions = [
    { value: '', label: followSettingsLabel(reasoningLabel(settings.reasoningEffort)) },
    ...REASONING_OPTIONS.map((option) => ({ value: option.value, label: option.label }))
  ]
  const maxTokensOptions = [
    { value: '', label: followSettingsLabel(maxTokensLabel(settings.maxTokens)) },
    ...MAX_OUTPUT_OPTIONS.map((option) => ({
      value: String(option.value),
      label: option.label
    }))
  ]

  /** 提交：对话模式发送消息，生成模式启动图片/视频任务。 */
  const submit = (): void => {
    // 上传未完成时发送会让待传文件脱离当前消息、残留在托盘里。
    if (pending || picking) return
    if (composerMode === 'chat') {
      if (incompatibleKinds.length > 0) {
        useAppStore
          .getState()
          .notify(
            'error',
            `当前模型 ${conversation?.model ?? ''} 不支持${incompatibleLabel}输入，请先切换模型`
          )
        return
      }
      void useChatStore.getState().send(draft)
      return
    }
    if (genBlocked) return
    void useChatStore.getState().startGeneration(
      draft,
      composerMode === 'image'
        ? { size: imageSize }
        : { size: videoSize, durationSeconds: videoDuration }
    )
  }

  /** 粘贴处理：优先取 files，部分平台只提供 items，因此再兜底遍历一次。 */
  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>): void => {
    const files = Array.from(event.clipboardData.files)
    if (files.length === 0) {
      for (const item of Array.from(event.clipboardData.items)) {
        if (item.kind !== 'file') continue
        const file = item.getAsFile()
        if (file) files.push(file)
      }
    }
    if (files.length === 0) return
    event.preventDefault()
    if (generating) {
      useAppStore
        .getState()
        .notify('info', '生成模式不支持附件，请切回「对话」后再发送图片或视频')
      return
    }
    void useChatStore.getState().pasteAttachments(files)
  }

  /**
   * 回车行为：按设置决定 Enter 或 ⌘/Ctrl+Enter 发送；
   * 输入法组合期间不触发，Shift+Enter 始终换行。
   */
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
    const modifier = event.metaKey || event.ctrlKey
    const shouldSend = !event.shiftKey && (modifier || sendOnEnter)
    if (!shouldSend) return
    event.preventDefault()
    submit()
  }

  /** 打开系统文件选择器添加指定类型的附件。 */
  const pick = (kind: AttachmentKind): void => {
    void useChatStore.getState().pickAttachment(kind)
  }

  return (
    <div className="shrink-0 bg-surface-0/70 px-3 pb-4 pt-3 backdrop-blur-xl @md:px-6">
      <div className="mx-auto w-full max-w-3xl">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          {/* 模式切换：对话 / 图片生成 / 视频生成 */}
          <div className="inline-flex items-center gap-0.5 rounded-lg border border-border bg-surface-1/60 p-0.5">
            {MODES.map((item) => (
              <button
                key={item.value}
                type="button"
                aria-pressed={composerMode === item.value}
                onClick={() => setComposerMode(item.value)}
                className={cn(
                  'flex items-center gap-1.5 rounded-md px-2.5 py-1 text-[11px] transition-colors',
                  composerMode === item.value
                    ? 'bg-primary/20 text-text-primary'
                    : 'text-text-muted hover:bg-surface-2 hover:text-text-secondary'
                )}
              >
                <Icon name={item.icon} className="size-3.5" />
                {item.label}
              </button>
            ))}
          </div>
          {generating ? (
            <span className="hidden items-center gap-1.5 font-mono text-[9px] text-text-muted @2xl:flex">
              <Icon name="sparkle" className="size-3 text-primary" />
              由供应商生成
            </span>
          ) : null}
        </div>

        {/* 生成能力不足：给出一键切换模型的快捷项；聊天模式不展示 */}
        {generating && genBlocked ? (
          <div className="mb-2 rounded-lg border border-warning/30 bg-warning/[0.07] px-3 py-2">
            <p className="text-[11px] leading-relaxed text-warning">
              {endpointBlocked
                ? `DeepSeek 官方 API 不提供${
                    kind === 'image' ? '图片' : '视频'
                  }生成，手动能力标记不会改变这一限制。`
                : `当前模型 ${conversation?.model ?? '（未选择）'} 未声明${
                    kind === 'image' ? '图片' : '视频'
                  }生成能力。`}
              {genSuggestionButtons.length > 0
                ? '可切换到以下已配置的生成模型：'
                : '请到供应商页配置 OpenAI、Google Gemini 等支持生成的供应商。'}
            </p>
            <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
              {genSuggestionButtons.map((suggestion) => (
                <Button
                  key={suggestion.key}
                  size="sm"
                  variant="ghost"
                  title={suggestion.title}
                  className="h-7 px-2 font-mono text-[10px]"
                  onClick={() => {
                    void useChatStore
                      .getState()
                      .setModel(
                        suggestion.providerId,
                        suggestion.modelId,
                        conversation?.id
                      )
                  }}
                >
                  {suggestion.label}
                </Button>
              ))}
              {genSuggestionButtons.length === 0 ? (
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-7 px-2 text-[10px]"
                  onClick={() => useAppStore.getState().setView('providers')}
                >
                  去供应商页配置
                </Button>
              ) : null}
            </div>
            {crossHasNonChatModel ? (
              <p className="mt-1 px-1 text-[9px] leading-relaxed text-text-muted">
                生成模型通常不支持对话；切回「对话」前请重新选择聊天模型。
              </p>
            ) : null}
          </div>
        ) : null}

        {/* 附件与当前模型能力不匹配的提示 */}
        {!generating && incompatibleKinds.length > 0 ? (
          <div className="mb-2 rounded-lg border border-warning/30 bg-warning/[0.07] px-3 py-2">
            <p className="text-[11px] leading-relaxed text-warning">
              当前模型 {conversation?.model ?? '（未选择）'} 不支持
              {incompatibleLabel}输入，发送前请切换模型。
            </p>
            <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
              {switchSuggestions.map((suggestion) => (
                <Button
                  key={`${suggestion.providerId}:${suggestion.model.id}`}
                  size="sm"
                  variant="ghost"
                  title={`切换到 ${suggestion.providerLabel} · ${suggestion.model.id}`}
                  className="h-7 px-2 font-mono text-[10px]"
                  onClick={() => {
                    void useChatStore
                      .getState()
                      .setModel(
                        suggestion.providerId,
                        suggestion.model.id,
                        conversation?.id
                      )
                  }}
                >
                  {suggestion.model.id}
                </Button>
              ))}
              {switchSuggestions.length === 0 ? (
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-7 px-2 text-[10px]"
                  onClick={() => useAppStore.getState().setView('providers')}
                >
                  去供应商页配置
                </Button>
              ) : null}
            </div>
          </div>
        ) : null}

        {/* 待发送附件托盘 */}
        {!generating && tray.length > 0 ? (
          <div className="mb-2 flex flex-wrap gap-2">
            {tray.map((attachment) => (
              <AttachmentChip
                key={attachment.id}
                attachment={attachment}
                warning={
                  attachmentKindSupported(attachment.kind, model?.capabilities, {
                    imageFallback
                  })
                    ? (unknownCapabilityWarning(
                        attachment.kind,
                        model?.capabilities
                      ) ??
                      (imageFallback &&
                      attachment.kind === 'image' &&
                      model?.capabilities?.includes('text-only')
                        ? '将通过图片识别工具转写后发送'
                        : undefined))
                    : `当前模型不支持${KIND_LABEL[attachment.kind]}输入`
                }
                onRemove={() => removeAttachment(attachment.id)}
              />
            ))}
          </div>
        ) : null}
        {generating && tray.length > 0 ? (
          <p className="mb-2 px-1 text-[10px] leading-relaxed text-text-muted">
            已暂存 {tray.length} 个附件，切回「对话」后可继续发送。
          </p>
        ) : null}

        {/* 输入框与底部操作条 */}
        <div className="glass-panel rounded-2xl p-2.5 transition-colors focus-within:border-primary/35">
          {/* 技能条只影响普通对话；生成模式不拼接技能提示词 */}
          {composerMode === 'chat' ? (
            <SkillBar
              skillIds={conversation?.skillIds}
              pending={pending}
              onChange={async (skillIds) => {
                const current = useChatStore.getState()
                const target =
                  conversation ?? (await current.ensureConversation())
                if (!target) return
                await current.setConversationSkills(target.id, skillIds)
              }}
            />
          ) : null}
          <textarea
            ref={textareaRef}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
            rows={1}
            placeholder={
              pending
                ? composerMode === 'chat'
                  ? '正在生成回复…'
                  : '正在生成，可随时停止…'
                : composerMode === 'image'
                  ? '描述要生成的图片，例如：雨夜霓虹街道，电影感光效…'
                  : composerMode === 'video'
                    ? '描述要生成的视频，包括主体、动作与镜头…'
                    : '输入消息，Enter 发送，Shift+Enter 换行…'
            }
            className="block max-h-[200px] min-h-[30px] w-full resize-none bg-transparent px-2 py-1.5 text-[14px] leading-relaxed text-text-primary placeholder:text-text-muted focus:outline-none"
          />

          {/* 对话参数面板：只影响本次输入，不写入设置 */}
          {showParams && !generating ? (
            <div className="mx-1 mb-1.5 rounded-lg border border-border bg-surface-0/70 px-2 py-2">
              <div className="flex flex-wrap items-center gap-2">
                <OptionSelect
                  label="温度"
                  value={temperatureValue}
                  options={temperatureOptions}
                  onChange={(value) =>
                    setComposerOptions({
                      temperature: value === '' ? undefined : Number(value)
                    })
                  }
                />
                <OptionSelect
                  label="推理"
                  value={reasoningValue}
                  options={reasoningOptions}
                  onChange={(value) =>
                    setComposerOptions({
                      reasoningEffort:
                        value === '' ? undefined : (value as ReasoningEffort)
                    })
                  }
                />
                <OptionSelect
                  label="最大输出"
                  value={maxTokensValue}
                  options={maxTokensOptions}
                  onChange={(value) =>
                    setComposerOptions({
                      maxTokens: value === '' ? undefined : Number(value)
                    })
                  }
                />
                {hasParamOverrides ? (
                  <button
                    type="button"
                    onClick={() =>
                      setComposerOptions({
                        temperature: undefined,
                        reasoningEffort: undefined,
                        maxTokens: undefined
                      })
                    }
                    className="ml-auto rounded px-1.5 py-1 text-[10px] text-text-muted transition-colors hover:bg-surface-2 hover:text-text-secondary"
                  >
                    恢复默认
                  </button>
                ) : null}
              </div>
              <p className="mt-1.5 px-1 text-[9px] leading-relaxed text-text-muted">
                “跟随设置”使用设置页的全局默认值；调整仅对本次对话生效，不会写入设置。
              </p>
              <p className="mt-1 px-1 text-[9px] leading-relaxed text-text-secondary">
                本次使用：{effectiveParamsLabel}
              </p>
              {paramNote ? (
                <p className="mt-1 px-1 text-[9px] leading-relaxed text-text-muted">
                  {paramNote}
                </p>
              ) : null}
            </div>
          ) : null}

          <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2">
            {generating ? (
              <div className="flex flex-wrap items-center gap-2">
                {composerMode === 'image' ? (
                  <OptionSelect
                    label="尺寸"
                    value={imageSize}
                    options={IMAGE_SIZES.map((value) => ({
                      value,
                      label: value === 'auto' ? '自动' : value
                    }))}
                    onChange={setImageSize}
                  />
                ) : (
                  <>
                    <OptionSelect
                      label="比例"
                      value={videoSize}
                      options={VIDEO_SIZES.map((value) => ({
                        value,
                        label: value === '1280x720' ? '横屏 16:9' : '竖屏 9:16'
                      }))}
                      onChange={setVideoSize}
                    />
                    <OptionSelect
                      label="时长"
                      value={String(videoDuration)}
                      options={VIDEO_DURATIONS.map((value) => ({
                        value: String(value),
                        label: `${value} 秒`
                      }))}
                      onChange={(value) => setVideoDuration(Number(value))}
                    />
                  </>
                )}
                {!endpointBlocked && genSupport.unknown && model ? (
                  <span className="text-[9px] text-text-muted">
                    能力未校验，将直接尝试
                  </span>
                ) : null}
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-0.5">
                <AttachButton
                  icon="image"
                  label="图片"
                  disabled={picking}
                  title="上传图片（JPG / PNG / WebP / GIF）；若当前模型不支持，会在发送前提示切换"
                  onClick={() => pick('image')}
                />
                <AttachButton
                  icon="file"
                  label="文档"
                  disabled={picking}
                  title="上传文档（PDF / Word / Excel / PowerPoint / CSV / JSON / TXT / MD）"
                  onClick={() => pick('document')}
                />
                <AttachButton
                  icon="film"
                  label="视频"
                  disabled={picking}
                  title="上传视频（MP4 / MOV / WebM）；若当前模型不支持，会在发送前提示切换"
                  onClick={() => pick('video')}
                />
                <span className="mx-1 h-4 w-px bg-white/10" aria-hidden="true" />
                <button
                  type="button"
                  aria-pressed={showParams}
                  title="调整灵敏度：温度、推理强度与最大输出；仅对本次对话生效"
                  onClick={() => setShowParams((value) => !value)}
                  className={cn(
                    'flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-[11px] transition-colors hover:bg-surface-2',
                    showParams || hasParamOverrides
                      ? 'text-text-secondary'
                      : 'text-text-muted hover:text-text-secondary'
                  )}
                >
                  <Icon name="sliders" className="size-3.5" />
                  参数
                  {hasParamOverrides ? (
                    <span
                      className="size-1.5 rounded-full bg-cyan"
                      aria-hidden="true"
                    />
                  ) : null}
                </button>
                {picking ? (
                  <span className="ml-2 flex items-center gap-1.5 text-[10px] text-cyan/80">
                    <span className="size-1.5 rounded-full bg-cyan animate-[led-pulse_1.2s_ease-in-out_infinite]" />
                    处理附件中
                  </span>
                ) : null}
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2.5">
              <span className="hidden font-mono text-[9px] text-text-muted @2xl:block">
                {sendOnEnter ? 'Enter 发送' : '⌘/Ctrl + Enter 发送'}
              </span>
              {pending ? (
                <Button
                  variant="danger"
                  size="sm"
                  onClick={() =>
                    void (generation
                      ? useChatStore.getState().cancelGeneration()
                      : useChatStore.getState().cancel())
                  }
                >
                  <Icon name="stop" className="size-3.5" />
                  停止
                </Button>
              ) : (
                <Button
                  variant="primary"
                  size="sm"
                  disabled={
                    picking ||
                    (generating
                      ? !draft.trim() || genBlocked
                      : !draft.trim() && tray.length === 0)
                  }
                  onClick={submit}
                >
                  <Icon name={generating ? 'sparkle' : 'send'} className="size-3.5" />
                  {generating ? '生成' : '发送'}
                </Button>
              )}
            </div>
          </div>
        </div>

        <p className="mt-2 px-1 text-[10px] leading-relaxed text-text-muted">
          {generating
            ? '由所选供应商生成，可能产生费用；视频通常需要 1–5 分钟，可随时停止。生成结果会保存在当前对话。'
            : '支持图片 / 视频 / 文档（PDF、Word、Excel、PowerPoint、CSV、JSON、TXT、MD）与粘贴图片/视频（不超过 100MB）。附件在本机预处理后，仅发送模型需要的内容。'}
        </p>
      </div>
    </div>
  )
}

/** 生成参数下拉项（尺寸、比例、时长）。 */
function OptionSelect({
  label,
  value,
  options,
  onChange
}: {
  /** 左侧字段名。 */
  label: string
  /** 当前选中值。 */
  value: string
  /** 可选值及显示文案。 */
  options: { value: string; label: string }[]
  /** 选择变更回调。 */
  onChange: (value: string) => void
}): JSX.Element {
  return (
    <label className="flex min-w-0 max-w-full items-center gap-1.5 rounded-lg border border-border-strong bg-field px-2 py-1">
      <span className="shrink-0 text-[9px] uppercase tracking-wider text-text-muted">{label}</span>
      <select
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className="min-w-0 max-w-full bg-transparent text-[11px] text-text-secondary focus:outline-none"
      >
        {options.map((option) => (
          <option key={option.value} value={option.value} className="bg-field">
            {option.label}
          </option>
        ))}
      </select>
    </label>
  )
}

/** 附件按钮属性。 */
interface AttachButtonProps {
  /** 图标。 */
  icon: IconName
  /** 按钮文字。 */
  label: string
  /** 上传进行中时禁用。 */
  disabled: boolean
  /** 提示文案（同时作为无障碍标签）。 */
  title: string
  /** 点击回调。 */
  onClick: () => void
}

/** 附件类型选择按钮。 */
function AttachButton({
  icon,
  label,
  disabled,
  title,
  onClick
}: AttachButtonProps): JSX.Element {
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        'flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-[11px] transition-colors',
        disabled
          ? 'text-text-muted opacity-60'
          : 'text-text-muted hover:bg-surface-2 hover:text-text-secondary'
      )}
    >
      <Icon name={icon} className="size-3.5" />
      {label}
    </button>
  )
}

