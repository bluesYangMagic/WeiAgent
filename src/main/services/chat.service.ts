/**
 * 聊天流式服务。
 *
 * 负责落库用户消息、创建助手占位、拼装回传给模型的历史，并把侧车 SSE
 * 事件转换为渲染进程可消费的推送。同一会话同时只允许一个长任务（见
 * `ConversationActivity`）。
 */
import type { ChatRegenerateInput, ChatSendInput } from '@shared/ipc/contracts'
import type { ChatOptions, ChatRegenerateResult, ChatSendResult } from '@shared/domain/chat'
import type { AttachmentMeta } from '@shared/domain/attachment'
import type { Message, TokenUsage } from '@shared/domain/message'
import type { StreamPush, UnifiedStreamEvent } from '@shared/domain/stream'
import type { Skill } from '@shared/domain/skill'
import { SkillError } from '@shared/domain/skill'
import { MAX_SYSTEM_PROMPT_CHARS } from '@shared/lib/prompt'
import {
  composeSkillCatalog,
  composeSkillPrompt,
  extractSkillDraft,
  shouldWriteSkill
} from '@shared/lib/skill-prompt'
import type { AttachmentRepository } from '../repositories/attachment.repo'
import type { ConversationRepository } from '../repositories/conversation.repo'
import type { MessageRepository } from '../repositories/message.repo'
import type { SettingsRepository } from '../repositories/settings.repo'
import type { ApiProxy } from './api-proxy'
import { resolveChatOptions } from './chat-options'
import { ConversationActivity } from './conversation-activity'
import type { SkillService } from './skill.service'
import { toAttachmentMeta } from './generation.service'

/** 用户要求配置技能时追加的创建指令。 */
const SKILL_WRITE_PROMPT = [
  '【技能配置】',
  '当用户要求创建/修改技能时，在回答末尾输出一个 ```skill 围栏，内容为 JSON：',
  '{"id":"已有技能 ID（可选）","name":"...","description":"...","instructions":"...","tools":["image","vision"],"enabledByDefault":false}',
  '规则：更新已有技能必须带 id；不要创建同名技能；instructions 写可直接执行的规则/步骤；不要包含密钥、隐私或凭证；只输出一个块；输出后用一句话说明用途，不要声称已保存。'
].join('\n')

/** 系统提示词硬上限（与 composeSystemPrompt 保持一致）。 */
const SYSTEM_PROMPT_LIMIT = MAX_SYSTEM_PROMPT_CHARS

/** 发送给侧车的单轮消息：附件只传 ID，由侧车读取本地文件。 */
interface WireMessage {
  /** 角色；系统提示词单独放在 options 中。 */
  role: 'user' | 'assistant'
  /** 文本内容。 */
  content: string
  /** 用户消息引用的附件 ID；助手消息恒为空。 */
  attachmentIds: string[]
}

/** 聊天请求的生命周期管理。 */
export class ChatService {
  /** 请求 ID → 取消控制器，用于“停止生成”。 */
  private readonly controllers = new Map<string, AbortController>()

  constructor(
    private readonly conversations: ConversationRepository,
    private readonly messages: MessageRepository,
    private readonly attachments: AttachmentRepository,
    private readonly settings: SettingsRepository,
    private readonly api: ApiProxy,
    private readonly broadcast: (push: StreamPush) => void,
    private readonly activity: ConversationActivity = new ConversationActivity(),
    /** 技能服务；未注入时技能功能关闭（现有测试无需改构造）。 */
    private readonly skills?: SkillService
  ) {}

  /**
   * 发送一条消息。
   *
   * 先写入用户消息与助手占位，再异步开流；本方法在流开始后立即返回消息 ID，
   * 内容通过 `chat:stream` 推送。初始化阶段失败时释放会话锁。
   */
  async send(input: ChatSendInput): Promise<ChatSendResult> {
    const conversation = this.conversations.get(input.conversationId)
    if (!conversation) throw new Error('会话不存在')
    this.activity.acquire(input.conversationId, input.requestId)
    let started = false
    try {
      const attachmentMetas = this.attachments.getMany(input.attachmentIds)
      const priorMessages = this.messages.list(input.conversationId)
      const userMessage = this.messages.create({
        conversationId: input.conversationId,
        role: 'user',
        content: input.content,
        attachments: attachmentMetas
      })
      // 首条消息用内容前 30 字自动命名会话；已有标题则不覆盖。
      if (
        priorMessages.length === 0 &&
        conversation.title === '新会话' &&
        input.content.trim()
      ) {
        this.conversations.rename(
          input.conversationId,
          input.content.trim().replace(/\s+/g, ' ').slice(0, 30)
        )
      }
      // 请求里携带的模型视为对会话的显式切换，需持久化以便刷新后一致。
      this.conversations.updateModel(input.conversationId, input.providerId, input.model)
      this.conversations.touch(input.conversationId)

      const assistantMessage = this.messages.create({
        conversationId: input.conversationId,
        role: 'assistant',
        status: 'streaming'
      })

      const history = this.buildWireHistory(input.conversationId)
      const activeSkills = this.skills?.resolveActive(conversation.skillIds) ?? []
      const writeIntent = Boolean(this.skills) && shouldWriteSkill(input.content)
      const payload = this.buildPayload(
        input.conversationId,
        input.providerId,
        input.model,
        history,
        input.options,
        activeSkills,
        writeIntent
      )
      this.startStream(
        input.requestId,
        assistantMessage.id,
        input.providerId,
        payload,
        input.conversationId,
        writeIntent
      )
      started = true
      return { userMessageId: userMessage.id, assistantMessageId: assistantMessage.id }
    } finally {
      // 只有流真正启动后，锁才由 runStream 的 finally 释放。
      if (!started) this.activity.release(input.conversationId, input.requestId)
    }
  }

  /**
   * 原地重新生成最后一条助手回复。
   *
   * 只允许最后一条、已完成、非生成类的助手消息；历史在重置前构建，
   * 这样被替换的旧回答不会进入上下文。
   */
  async regenerate(input: ChatRegenerateInput): Promise<ChatRegenerateResult> {
    const conversation = this.conversations.get(input.conversationId)
    if (!conversation) throw new Error('会话不存在')
    this.activity.acquire(input.conversationId, input.requestId)
    let started = false
    try {
      const messages = this.messages.list(input.conversationId)
      const target = messages[messages.length - 1]
      if (!target || target.id !== input.assistantMessageId) {
        throw new Error('只能刷新最后一条回复')
      }
      if (target.role !== 'assistant') throw new Error('只能刷新助手回复')
      if (target.status === 'streaming') throw new Error('回复正在生成中')
      if (target.generation) throw new Error('这是生成的消息，请使用重新生成按钮')

      // 在重置行之前构建上下文：旧回答被排除，但它前面的用户轮次保留一次。
      const history = this.buildWireHistory(input.conversationId, target.id)
      if (history.length === 0) throw new Error('没有可重新生成的对话内容')

      const assistantMessage = this.messages.beginRegeneration(target.id)
      this.conversations.touch(input.conversationId)

      const activeSkills = this.skills?.resolveActive(conversation.skillIds) ?? []
      const lastUserContent =
        [...history].reverse().find((message) => message.role === 'user')?.content ?? ''
      const writeIntent = Boolean(this.skills) && shouldWriteSkill(lastUserContent)
      const payload = this.buildPayload(
        input.conversationId,
        conversation.providerId,
        conversation.model,
        history,
        input.options,
        activeSkills,
        writeIntent
      )
      this.startStream(
        input.requestId,
        assistantMessage.id,
        conversation.providerId,
        payload,
        input.conversationId,
        writeIntent
      )
      started = true
      return { assistantMessageId: assistantMessage.id }
    } finally {
      if (!started) this.activity.release(input.conversationId, input.requestId)
    }
  }

  /** 取消指定请求；未知 ID 静默忽略。 */
  cancel(requestId: string): void {
    this.controllers.get(requestId)?.abort()
  }

  /** 取消全部进行中的请求；退出应用时调用。 */
  cancelAll(): void {
    for (const controller of this.controllers.values()) controller.abort()
    this.controllers.clear()
  }

  /** 把本地消息转换为侧车需要的形状；可排除一条（被重新生成的）消息。 */
  private buildWireHistory(conversationId: string, excludeMessageId?: string): WireMessage[] {
    return this.messages
      .history(conversationId)
      .filter((message) => message.id !== excludeMessageId)
      .map((message) => ({
        role: message.role === 'assistant' ? 'assistant' : 'user',
        content: message.content,
        // 生成类助手消息已被 history() 排除；助手附件 ID 永远不回传给供应商。
        attachmentIds:
          message.role === 'user'
            ? message.attachments.map((attachment) => attachment.id)
            : []
      }))
  }

  /**
   * 组装侧车请求体。
   *
   * 参数按“单次覆盖 → 设置默认 → 供应商默认”合并；系统提示词同时包含
   * 内置助手设定与用户自定义补充提示（除非本次请求显式覆盖）。
   */
  private buildPayload(
    conversationId: string,
    providerId: string,
    model: string,
    messages: WireMessage[],
    options?: ChatOptions,
    activeSkills: Skill[] = [],
    writeIntent = false
  ): unknown {
    const settings = this.settings.get()
    const resolved = resolveChatOptions(settings, options)
    const basePrompt = resolved.systemPrompt ?? ''

    // 只有用户明确提到技能时才注入创建指令与目录，避免影响普通对话。
    const allSkills = this.skills?.list() ?? []
    const catalog =
      writeIntent && this.skills ? composeSkillCatalog(allSkills, 2000) : ''
    const intentBlock =
      writeIntent && this.skills
        ? `${SKILL_WRITE_PROMPT}\n现有技能：\n${catalog || '（无）'}`
        : ''

    // 技能声明工具时取并集；所有启用技能都没勾选工具则沿用全局默认。
    const restricted = activeSkills.some((skill) => skill.tools.length > 0)
    const wantsImage =
      !restricted || activeSkills.some((skill) => skill.tools.includes('image'))
    const wantsVision =
      !restricted || activeSkills.some((skill) => skill.tools.includes('vision'))
    const imageConfigured = Boolean(
      settings.imageToolProviderId && settings.imageToolModel
    )
    const visionConfigured = Boolean(
      settings.visionToolProviderId && settings.visionToolModel
    )
    const missing: string[] = []
    if (restricted) {
      if (
        activeSkills.some((skill) => skill.tools.includes('image')) &&
        !imageConfigured
      ) {
        missing.push('生图工具')
      }
      if (
        activeSkills.some((skill) => skill.tools.includes('vision')) &&
        !visionConfigured
      ) {
        missing.push('识图工具')
      }
    }
    const missingNote =
      missing.length > 0
        ? `注意：当前启用技能需要${missing.join('、')}，但尚未在设置中配置。`
        : ''

    const skillBudget = Math.max(
      0,
      SYSTEM_PROMPT_LIMIT -
        basePrompt.length -
        intentBlock.length -
        missingNote.length -
        64
    )
    const skillPrompt = composeSkillPrompt(activeSkills, skillBudget)
    // 顺序：基础提示 → 技能创建指令 → 启用技能 → 缺失工具提示；
    // 超长时截断的是技能正文，不会丢掉基础提示与创建指令。
    const systemPrompt = [basePrompt, intentBlock, skillPrompt.text, missingNote]
      .filter((part) => Boolean(part && part.trim()))
      .join('\n\n')
      .slice(0, SYSTEM_PROMPT_LIMIT)

    const payload: Record<string, unknown> = {
      conversationId,
      providerId,
      model,
      messages,
      options: systemPrompt ? { ...resolved, systemPrompt } : resolved
    }
    // 内置图像工具：两者都配置时才下发；资格判断由侧车完成。
    if (imageConfigured && wantsImage) {
      payload.imageTool = {
        providerId: settings.imageToolProviderId,
        model: settings.imageToolModel
      }
    }
    // 图片识别工具：只对显式 text-only 的聊天模型生效，资格判断同样在侧车。
    if (visionConfigured && wantsVision) {
      payload.visionTool = {
        providerId: settings.visionToolProviderId,
        model: settings.visionToolModel
      }
    }
    return payload
  }

  /** 注册取消控制器并异步启动流；不阻塞调用方。 */
  private startStream(
    requestId: string,
    assistantMessageId: string,
    providerId: string,
    payload: unknown,
    conversationId: string,
    writeIntent = false
  ): void {
    const controller = new AbortController()
    this.controllers.set(requestId, controller)
    void this.runStream(
      requestId,
      assistantMessageId,
      providerId,
      payload,
      controller,
      conversationId,
      writeIntent
    )
  }

  /**
   * 处理回答末尾的 ```skill 围栏：保存技能并从正文移除围栏。
   * 只在流正常完成时调用；失败会变成一段可读说明而不是中断回答。
   */
  private applySkillDraft(content: string, writeIntent: boolean): string {
    if (!writeIntent || !this.skills || !content.includes('```skill')) {
      return content
    }
    const result = extractSkillDraft(content)
    if (!result) {
      return `${content}${content ? '\n\n' : ''}技能草稿格式无法解析，未保存。`
    }
    const base = result.stripped
    try {
      const skill = this.skills.save(result.draft, 'ai')
      return `${base}${base ? '\n\n' : ''}已保存技能「${skill.name}」。可在输入框上方的技能条启用。`
    } catch (error) {
      const message = (error as Error).message || '保存失败'
      const existingId =
        error instanceof SkillError ? error.existingId : undefined
      return `${base}${base ? '\n\n' : ''}技能未保存：${message}${
        existingId ? `（现有技能 ID：${existingId}）` : ''
      }`
    }
  }

  /**
   * 消费侧车事件流并维护助手消息状态。
   *
   * 不变量：无论正常结束、报错还是取消，都必须落库一次终态、发送一次 `done`，
   * 并释放会话锁；否则渲染进程会一直停在“正在生成”状态。
   */
  private async runStream(
    requestId: string,
    assistantMessageId: string,
    providerId: string,
    payload: unknown,
    controller: AbortController,
    conversationId: string,
    writeIntent = false
  ): Promise<void> {
    let content = ''
    let reasoning = ''
    let usage: TokenUsage | undefined
    let finalized = false
    let doneEmitted = false
    /** 内置生图工具产出的附件；到达即落库，避免错误终态丢图。 */
    const generated: AttachmentMeta[] = []

    /** 向渲染进程推送单个流式事件。 */
    const emit = (event: UnifiedStreamEvent): void => {
      this.broadcast({ requestId, event })
    }

    /** 幂等地发送终止事件，避免重复触发前端收尾逻辑。 */
    const emitDone = (): void => {
      if (doneEmitted) return
      doneEmitted = true
      emit({ type: 'done' })
    }

    /** 幂等地写入消息终态。 */
    const finalize = (
      status: Message['status'],
      error?: Message['error']
    ): void => {
      if (finalized) return
      finalized = true
      this.messages.finalize(assistantMessageId, {
        content,
        reasoning,
        ...(usage ? { usage } : {}),
        status,
        ...(error ? { error } : {}),
        // 即使最后一轮模型报错，已生成的图片也要随消息落库。
        ...(generated.length > 0 ? { attachments: generated } : {})
      })
    }

    /** 正常完成：先保存技能围栏（如命中意图），再写入终态。 */
    const finalizeComplete = (): void => {
      if (finalized) return
      content = this.applySkillDraft(content, writeIntent)
      finalize('complete')
    }

    try {
      await this.api.streamSSE('/v1/chat/completions', {
        method: 'POST',
        body: payload,
        signal: controller.signal,
        // 按该会话供应商的源地址解析系统代理，与供应商测试/保存时的行为一致。
        providerId,
        onEvent: (event) => {
          switch (event.type) {
            case 'text-delta':
              content += event.text
              emit(event)
              break
            case 'reasoning-delta':
              reasoning += event.text
              emit(event)
              break
            case 'usage':
              usage = { inputTokens: event.inputTokens, outputTokens: event.outputTokens }
              emit(event)
              break
            case 'tool-call':
              // 侧车执行内置工具，主进程只负责把调用与进度透传给界面。
              emit(event)
              break
            case 'generation-progress':
              emit(event)
              break
            case 'vision-status':
              emit(event)
              break
            case 'generation-result': {
              const wire = event.attachment
              if (wire) {
                try {
                  const meta = toAttachmentMeta(wire)
                  // 立即落库：孤儿清理只在启动时执行，且错误终态也要带走附件。
                  this.attachments.save(conversationId, meta)
                  generated.push(meta)
                } catch {
                  // 登记失败不应吞掉正文与本条结果事件。
                }
              }
              emit(event)
              break
            }
            case 'error':
              finalize('error', {
                code: event.code,
                message: event.message,
                retryable: event.retryable
              })
              emit(event)
              break
            case 'done':
              finalizeComplete()
              emitDone()
              break
          }
        }
      })
      if (!finalized) finalizeComplete()
      // `error` 帧不一定会结束 SSE 响应体；这里始终补一个终止事件，
      // 保证渲染进程能退出 pending 状态。
      emitDone()
    } catch (error) {
      if (controller.signal.aborted) {
        // 用户主动停止：保留已生成的部分内容，状态记为 cancelled。
        finalize('cancelled')
      } else if (!finalized) {
        const message = (error as Error).message || '请求失败'
        finalize('error', { code: 'chat_failed', message, retryable: true })
        emit({ type: 'error', code: 'chat_failed', message, retryable: true })
      }
      emitDone()
    } finally {
      this.controllers.delete(requestId)
      this.activity.release(conversationId, requestId)
    }
  }
}
