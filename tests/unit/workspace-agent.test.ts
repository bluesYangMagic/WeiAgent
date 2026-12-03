import { afterEach, describe, expect, it, vi } from 'vitest'
import { createCanvasDocument } from '@shared/domain/canvas'
import type { CanvasAsset } from '@shared/domain/canvas'
import {
  addAsset,
  addLayer,
  createImageLayer,
  createTextLayer
} from '@shared/lib/canvas-ops'
import { DEFAULT_SETTINGS } from '@shared/domain/settings'
import type { WorkspaceCanvasPush, WorkspaceStreamPush } from '@shared/domain/workspace'
import type { ProviderInfo } from '@shared/domain/provider'
import type { ApiProxy } from '../../src/main/services/api-proxy'
import type { PreviewService } from '../../src/main/services/preview.service'
import {
  MAX_ROUNDS,
  WorkspaceAgentService,
  limitCanvasSummary,
  looksLikeEditRequest,
  type ReferenceLoader
} from '../../src/main/services/workspace-agent.service'
import { WorkspaceService } from '../../src/main/services/workspace.service'
import { WorkspaceRepository } from '../../src/main/repositories/workspace.repo'
import { SettingsRepository } from '../../src/main/repositories/settings.repo'
import { SkillRepository } from '../../src/main/repositories/skill.repo'
import { SkillService } from '../../src/main/services/skill.service'
import { Database } from '../../src/main/storage/database'

let database: Database | null = null

interface Harness {
  repo: WorkspaceRepository
  settings: SettingsRepository
  skills: SkillService
  workspaceId: string
  agent: WorkspaceAgentService
  calls: Array<Record<string, unknown>>
  canvasPushes: WorkspaceCanvasPush[]
  streamPushes: WorkspaceStreamPush[]
  /** 视觉/重绘上传的 mock，用于断言是否真的调用了视觉模型。 */
  upload: ReturnType<typeof vi.fn>
}

interface HarnessOptions {
  /** 视觉自检的画布截图；不传时 captureCanvas 返回占位 PNG。 */
  captureCanvas?: () => Promise<{ image: string; width: number; height: number }>
  /** /v1/vision/describe 的返回。 */
  visionResult?: { text: string }
  /** 参考图装载（默认不可用）。 */
  loadReference?: ReferenceLoader
  /** /v1/providers 返回的供应商目录，用于自动挑选视觉模型。 */
  providers?: ProviderInfo[]
}

function harness(
  scripts: Array<(body: Record<string, unknown>) => unknown[]>,
  options: HarnessOptions = {}
): Harness {
  database = new Database(':memory:')
  const repo = new WorkspaceRepository(database)
  const settings = new SettingsRepository(database)
  const skills = new SkillService(new SkillRepository(database))
  settings.set({ ...DEFAULT_SETTINGS, defaultProviderId: 'deepseek', defaultModel: 'deepseek-chat' })
  const workspace = repo.create(
    '测试',
    createCanvasDocument(800, 600),
    'deepseek',
    'deepseek-chat'
  )
  const calls: Array<Record<string, unknown>> = []
  let index = 0
  const api = {
    streamSSE: vi.fn(
      async (
        _path: string,
        options: {
          body: Record<string, unknown>
          onEvent: (event: unknown) => void
        }
      ) => {
        calls.push(options.body)
        const script = scripts[Math.min(index, scripts.length - 1)]!
        index += 1
        for (const event of script(options.body)) {
          options.onEvent(event)
        }
      }
    ),
    upload: vi.fn(async () => options.visionResult ?? { text: '' }),
    requestJson: vi.fn(async () => options.providers ?? [])
  }
  const service = new WorkspaceService(repo, settings, api as unknown as ApiProxy)
  const canvasPushes: WorkspaceCanvasPush[] = []
  const streamPushes: WorkspaceStreamPush[] = []
  const previews = {
    captureCanvas: vi.fn(
      options.captureCanvas ??
        (async () => ({ image: 'data:image/png;base64,AAAA', width: 8, height: 8 }))
    )
  }
  const agent = new WorkspaceAgentService(
    repo,
    service,
    settings,
    api as unknown as ApiProxy,
    previews as unknown as PreviewService,
    (push) => streamPushes.push(push),
    (push) => canvasPushes.push(push),
    options.loadReference,
    skills
  )
  return {
    repo,
    settings,
    skills,
    workspaceId: workspace.id,
    agent,
    calls,
    canvasPushes,
    streamPushes,
    upload: api.upload
  }
}

afterEach(() => {
  database?.close()
  database = null
})

describe('WorkspaceAgentService', () => {
  it('executes canvas tools, saves the canvas and re-issues the request', async () => {
    const args = JSON.stringify({
      type: 'shape',
      shape: 'rect',
      transform: { x: 10, y: 10, width: 100, height: 100 }
    })
    const h = harness([
      () => [
        {
          type: 'tool-call',
          call: { id: 't1', name: 'canvas_add_layer', arguments: args }
        },
        {
          type: 'tool-handoff',
          calls: [{ id: 't1', name: 'canvas_add_layer', arguments: args }],
          results: [],
          assistantText: '先加一个矩形'
        },
        { type: 'usage', inputTokens: 10, outputTokens: 2 },
        { type: 'done' }
      ],
      () => [
        { type: 'text-delta', text: '完成' },
        { type: 'usage', inputTokens: 5, outputTokens: 3 },
        { type: 'done' }
      ],
      () => [{ type: 'text-delta', text: '核对通过' }, { type: 'done' }]
    ])

    h.agent.send({ workspaceId: h.workspaceId, content: '加一个矩形', baseRevision: 0 })
    await vi.waitFor(() => {
      expect(h.repo.listMessages(h.workspaceId).some((item) => item.role === 'assistant')).toBe(true)
    })

    // 第一次请求声明了客户端工具
    const first = h.calls[0]
    expect(Array.isArray(first?.clientTools)).toBe(true)
    expect(
      (first?.clientTools as Array<{ name: string }>).some(
        (tool) => tool.name === 'canvas_add_layer'
      )
    ).toBe(true)

    // 画布被修改并落库
    const saved = h.repo.get(h.workspaceId)
    expect(saved?.canvas.rootOrder.length).toBe(1)
    expect(saved?.revision).toBe(1)
    expect(h.canvasPushes[0]?.source).toBe('ai')

    // 第二次请求带上了 assistant tool_calls 与 tool 回复
    const secondMessages = h.calls[1]?.messages as Array<Record<string, unknown>>
    expect(secondMessages.some((message) => message.role === 'tool')).toBe(true)
    expect(
      secondMessages.some(
        (message) => message.role === 'assistant' && Array.isArray(message.toolCalls)
      )
    ).toBe(true)

    const assistant = h.repo
      .listMessages(h.workspaceId)
      .find((item) => item.role === 'assistant')
    // 多轮正文累积，而不是只保留最后一轮（“回答缩水”的根因）。
    expect(assistant?.content).toBe('先加一个矩形\n\n完成')
    expect(assistant?.mode).toBe('auto')
    expect(assistant?.tools?.[0]?.status).toBe('succeeded')
  })

  it('feeds tool errors back without aborting the turn', async () => {
    const args = JSON.stringify({ layerId: 'missing', opacity: 0.5 })
    const h = harness([
      () => [
        {
          type: 'tool-handoff',
          calls: [{ id: 't1', name: 'canvas_update_layer', arguments: args }],
          results: [],
          assistantText: ''
        },
        { type: 'done' }
      ],
      () => [{ type: 'text-delta', text: '该图层不存在' }, { type: 'done' }]
    ])

    h.agent.send({ workspaceId: h.workspaceId, content: '改透明度', baseRevision: 0 })
    await vi.waitFor(() => {
      expect(h.calls.length).toBe(2)
      expect(h.repo.listMessages(h.workspaceId).some((item) => item.role === 'assistant')).toBe(true)
    })

    const secondMessages = h.calls[1]?.messages as Array<Record<string, unknown>>
    const toolMessage = secondMessages.find((message) => message.role === 'tool')
    expect(toolMessage).toBeTruthy()
    expect(String(toolMessage?.content)).toContain('layer_not_found')
    // 没有成功修改，因此不产生画布广播
    expect(h.canvasPushes).toEqual([])
    const assistant = h.repo
      .listMessages(h.workspaceId)
      .find((item) => item.role === 'assistant')
    expect(assistant?.tools?.[0]?.status).toBe('failed')
  })

  it('stops after the maximum number of tool rounds', async () => {
    const args = JSON.stringify({
      type: 'shape',
      shape: 'rect',
      transform: { x: 0, y: 0, width: 100, height: 100 }
    })
    const round = () => [
      {
        type: 'tool-handoff',
        calls: [{ id: `t${Math.random()}`, name: 'canvas_add_layer', arguments: args }],
        results: [],
        assistantText: ''
      },
      { type: 'done' }
    ]
    const h = harness([round, round, round, round, round, round, round])

    h.agent.send({ workspaceId: h.workspaceId, content: '不断加矩形', baseRevision: 0 })
    await vi.waitFor(() => {
      expect(h.repo.listMessages(h.workspaceId).some((item) => item.role === 'assistant')).toBe(true)
    })
    expect(h.calls.length).toBe(MAX_ROUNDS)
    expect(h.repo.get(h.workspaceId)?.canvas.rootOrder.length).toBe(MAX_ROUNDS)
    // 没有模型正文时用工具结果生成确定性总结，并明确提示到达上限。
    const assistant = h.repo
      .listMessages(h.workspaceId)
      .find((item) => item.role === 'assistant')
    expect(assistant?.content).toContain('已完成以下画布操作')
    expect(assistant?.content).toContain('已达到本轮执行上限')
  })

  it('repairs missing items reported by the verification round', async () => {
    const args = JSON.stringify({
      type: 'shape',
      shape: 'rect',
      transform: { x: 0, y: 0, width: 100, height: 100 }
    })
    const h = harness([
      () => [
        {
          type: 'tool-handoff',
          calls: [{ id: 'a1', name: 'canvas_add_layer', arguments: args }],
          results: [],
          assistantText: ''
        },
        { type: 'done' }
      ],
      () => [{ type: 'text-delta', text: '先加一个区块' }, { type: 'done' }],
      () => [{ type: 'text-delta', text: '缺少页脚' }, { type: 'done' }],
      () => [
        {
          type: 'tool-handoff',
          calls: [{ id: 'a2', name: 'canvas_add_layer', arguments: args }],
          results: [],
          assistantText: ''
        },
        { type: 'done' }
      ],
      () => [{ type: 'text-delta', text: '已补齐页脚' }, { type: 'done' }]
    ])
    h.agent.send({
      workspaceId: h.workspaceId,
      content: '做一个页面',
      baseRevision: 0
    })
    await vi.waitFor(() => {
      expect(
        h.repo.listMessages(h.workspaceId).some((item) => item.role === 'assistant')
      ).toBe(true)
    })

    expect(h.calls.length).toBe(5)
    const repairMessages =
      (h.calls[3]?.messages as Array<Record<string, unknown>> | undefined) ?? []
    expect(
      repairMessages.some(
        (message) =>
          message.role === 'user' &&
          String(message.content).includes('核对发现以下问题：缺少页脚')
      )
    ).toBe(true)
    // 修复轮必须带工具，才能真的改画布。
    expect(Array.isArray(h.calls[3]?.clientTools)).toBe(true)
    const assistant = h.repo
      .listMessages(h.workspaceId)
      .find((item) => item.role === 'assistant')
    expect(assistant?.content).toContain('核对：缺少页脚')
    expect(assistant?.content).toContain('已补齐页脚')
  })

  it('plan mode makes one tool-free call and leaves the canvas untouched', async () => {
    const h = harness([
      () => [
        { type: 'text-delta', text: '计划：先做导航，再做 hero。' },
        { type: 'done' }
      ]
    ])

    h.agent.send({
      workspaceId: h.workspaceId,
      content: '做一个落地页',
      baseRevision: 0,
      mode: 'plan'
    })
    await vi.waitFor(() => {
      expect(
        h.repo.listMessages(h.workspaceId).some((item) => item.role === 'assistant')
      ).toBe(true)
    })

    expect(h.calls.length).toBe(1)
    expect(h.calls[0]?.clientTools).toBeUndefined()
    expect(h.canvasPushes).toEqual([])
    expect(h.repo.get(h.workspaceId)?.revision).toBe(0)
    expect(h.repo.get(h.workspaceId)?.mode).toBe('plan')

    const systemPrompt = String(
      (h.calls[0]?.options as { systemPrompt?: string } | undefined)?.systemPrompt
    )
    expect(systemPrompt).toContain('计划')
    expect(systemPrompt).not.toContain('工作流：')

    const assistant = h.repo
      .listMessages(h.workspaceId)
      .find((item) => item.role === 'assistant')
    expect(assistant?.mode).toBe('plan')
    expect(assistant?.content).toBe('计划：先做导航，再做 hero。')
  })

  it('nudges once when the model replies without calling tools', async () => {
    const args = JSON.stringify({
      type: 'shape',
      shape: 'rect',
      transform: { x: 0, y: 0, width: 100, height: 100 }
    })
    const h = harness([
      () => [
        { type: 'text-delta', text: '我可以帮你修改画布。' },
        { type: 'done' }
      ],
      () => [
        {
          type: 'tool-handoff',
          calls: [{ id: 't1', name: 'canvas_add_layer', arguments: args }],
          results: [],
          assistantText: ''
        },
        { type: 'done' }
      ],
      () => [{ type: 'text-delta', text: '已添加矩形。' }, { type: 'done' }],
      () => [{ type: 'text-delta', text: '核对通过' }, { type: 'done' }]
    ])

    h.agent.send({ workspaceId: h.workspaceId, content: '加个矩形', baseRevision: 0 })
    await vi.waitFor(() => {
      expect(
        h.repo.listMessages(h.workspaceId).some((item) => item.role === 'assistant')
      ).toBe(true)
    })

    expect(h.calls.length).toBe(4)
    const nudgeMessages = h.calls[1]?.messages as Array<Record<string, unknown>>
    expect(
      nudgeMessages.some(
        (message) =>
          message.role === 'user' &&
          String(message.content).includes('你还没有调用任何画布工具')
      )
    ).toBe(true)
    expect(h.repo.get(h.workspaceId)?.canvas.rootOrder.length).toBe(1)
  })

  it('defaults maxTokens to 8192 when the user has not set one', async () => {
    const h = harness([() => [{ type: 'text-delta', text: '计划' }, { type: 'done' }]])
    h.agent.send({
      workspaceId: h.workspaceId,
      content: '计划一下',
      baseRevision: 0,
      mode: 'plan'
    })
    await vi.waitFor(() => {
      expect(h.calls.length).toBe(1)
      expect(
        h.repo.listMessages(h.workspaceId).some((item) => item.role === 'assistant')
      ).toBe(true)
    })
    const options = h.calls[0]?.options as { maxTokens?: number }
    expect(options.maxTokens).toBe(8192)
  })

  it('uses the reasoning budget for deepseek-flash', async () => {
    const h = harness([() => [{ type: 'text-delta', text: '计划' }, { type: 'done' }]])
    h.repo.setModel(h.workspaceId, 'deepseek', 'deepseek-flash')
    h.agent.send({
      workspaceId: h.workspaceId,
      content: '计划一下',
      baseRevision: 0,
      mode: 'plan'
    })
    await vi.waitFor(() => {
      expect(h.calls.length).toBe(1)
      expect(
        h.repo.listMessages(h.workspaceId).some((item) => item.role === 'assistant')
      ).toBe(true)
    })
    const options = h.calls[0]?.options as { maxTokens?: number }
    expect(options.maxTokens).toBe(32768)
  })

  it('keeps an explicit user maxTokens value', async () => {
    const h = harness([() => [{ type: 'text-delta', text: '计划' }, { type: 'done' }]])
    h.settings.set({ maxTokens: 2048 })
    h.agent.send({
      workspaceId: h.workspaceId,
      content: '计划一下',
      baseRevision: 0,
      mode: 'plan'
    })
    await vi.waitFor(() => {
      expect(h.calls.length).toBe(1)
      expect(
        h.repo.listMessages(h.workspaceId).some((item) => item.role === 'assistant')
      ).toBe(true)
    })
    const options = h.calls[0]?.options as { maxTokens?: number }
    expect(options.maxTokens).toBe(2048)
  })

  it('maps a tools_not_supported error to an actionable message and persists it', async () => {
    const h = harness([
      () => [
        {
          type: 'error',
          code: 'tools_not_supported',
          message: '适配器不支持工具调用',
          retryable: false
        },
        { type: 'done' }
      ]
    ])

    h.agent.send({ workspaceId: h.workspaceId, content: '做张海报', baseRevision: 0 })
    await vi.waitFor(() => {
      expect(
        h.repo.listMessages(h.workspaceId).some((item) => item.role === 'assistant')
      ).toBe(true)
    })

    const assistant = h.repo
      .listMessages(h.workspaceId)
      .find((item) => item.role === 'assistant')
    expect(assistant?.content).toContain('不支持工具调用')
    expect(assistant?.content).toContain('计划')
    expect(assistant?.content).toContain('适配器不支持工具调用')
  })

  it('runs a visual review and adds one correction round when issues are found', async () => {
    const args = JSON.stringify({
      type: 'shape',
      shape: 'rect',
      transform: { x: 0, y: 0, width: 100, height: 100 }
    })
    const h = harness(
      [
        () => [
          {
            type: 'tool-handoff',
            calls: [{ id: 't1', name: 'canvas_add_layer', arguments: args }],
            results: [],
            assistantText: ''
          },
          { type: 'done' }
        ],
        () => [{ type: 'text-delta', text: '已完成矩形。' }, { type: 'done' }],
        () => [{ type: 'text-delta', text: '已修正重叠。' }, { type: 'done' }],
        () => [{ type: 'text-delta', text: '核对通过' }, { type: 'done' }]
      ],
      { visionResult: { text: '卡片重叠' } }
    )
    h.settings.set({ visionToolProviderId: 'openai', visionToolModel: 'gpt-4o' })

    h.agent.send({ workspaceId: h.workspaceId, content: '加个矩形', baseRevision: 0 })
    await vi.waitFor(() => {
      expect(
        h.repo.listMessages(h.workspaceId).some((item) => item.role === 'assistant')
      ).toBe(true)
    })

    expect(h.calls.length).toBe(4)
    const correctionMessages = h.calls[2]?.messages as Array<Record<string, unknown>>
    expect(
      correctionMessages.some(
        (message) =>
          message.role === 'user' &&
          String(message.content).includes('视觉检查发现：卡片重叠')
      )
    ).toBe(true)

    const assistant = h.repo
      .listMessages(h.workspaceId)
      .find((item) => item.role === 'assistant')
    expect(assistant?.content).toContain('已完成矩形。')
    expect(assistant?.content).toContain('已修正重叠。')
    expect(assistant?.content).not.toContain('视觉自检：')
  })

  it('does not add a correction round when the review is clean', async () => {
    const args = JSON.stringify({
      type: 'shape',
      shape: 'rect',
      transform: { x: 0, y: 0, width: 100, height: 100 }
    })
    const h = harness(
      [
        () => [
          {
            type: 'tool-handoff',
            calls: [{ id: 't1', name: 'canvas_add_layer', arguments: args }],
            results: [],
            assistantText: ''
          },
          { type: 'done' }
        ],
        () => [{ type: 'text-delta', text: '已完成矩形。' }, { type: 'done' }],
        () => [{ type: 'text-delta', text: '核对通过' }, { type: 'done' }]
      ],
      { visionResult: { text: '无严重问题' } }
    )
    h.settings.set({ visionToolProviderId: 'openai', visionToolModel: 'gpt-4o' })

    h.agent.send({ workspaceId: h.workspaceId, content: '加个矩形', baseRevision: 0 })
    await vi.waitFor(() => {
      expect(
        h.repo.listMessages(h.workspaceId).some((item) => item.role === 'assistant')
      ).toBe(true)
    })

    expect(h.calls.length).toBe(3)
    const assistant = h.repo
      .listMessages(h.workspaceId)
      .find((item) => item.role === 'assistant')
    expect(assistant?.content).toBe('已完成矩形。')
  })

  it('analyzes a reference image and injects the design spec', async () => {
    const h = harness(
      [() => [{ type: 'text-delta', text: '计划：按参考图布局。' }, { type: 'done' }]],
      {
        visionResult: { text: '{"palette":{"primary":"#0af"}}' },
        loadReference: async (id) => ({
          id,
          png: Buffer.from([1, 2, 3]),
          width: 400,
          height: 300,
          name: 'ref.png'
        })
      }
    )
    // 参考图识别必须使用视觉模型；手动成对配置在目录不可用时也生效。
    h.settings.set({
      visionToolProviderId: 'openai',
      visionToolModel: 'gpt-4o'
    })
    h.repo.saveAsset(h.workspaceId, {
      id: 'ref1',
      name: 'ref.png',
      mime: 'image/png',
      size: 3,
      kind: 'image',
      createdAt: new Date().toISOString()
    })

    h.agent.send({
      workspaceId: h.workspaceId,
      content: '',
      baseRevision: 0,
      mode: 'plan',
      referenceAssetId: 'ref1'
    })
    await vi.waitFor(() => {
      expect(
        h.repo.listMessages(h.workspaceId).some((item) => item.role === 'assistant')
      ).toBe(true)
    })

    expect(h.calls.length).toBe(1)
    const systemPrompt = String(
      (h.calls[0]?.options as { systemPrompt?: string } | undefined)?.systemPrompt
    )
    expect(systemPrompt).toContain('参考图分析')
    expect(systemPrompt).toContain('#0af')

    const user = h.repo
      .listMessages(h.workspaceId)
      .find((item) => item.role === 'user')
    expect(user?.referenceAssetId).toBe('ref1')
    expect(user?.content).toContain('参考图')

    const status = h.streamPushes
      .map((push) => push.event)
      .filter(
        (event) => event.type === 'vision-status' && event.scope === 'reference'
      )
      .at(-1)
    expect(status).toMatchObject({
      status: 'ok',
      providerId: 'openai',
      model: 'gpt-4o',
      source: 'setting'
    })
  })

  it('never sends a reference to a text-only chat model', async () => {
    const providers: ProviderInfo[] = [
      {
        id: 'deepseek',
        label: 'DeepSeek',
        adapter: 'openai-compatible',
        defaultBaseUrl: null,
        requiresKey: true,
        hasKey: true,
        models: [{ id: 'deepseek-chat', capabilities: ['text', 'text-only'] }],
        lastValidatedAt: null
      }
    ]
    const h = harness(
      [() => [{ type: 'text-delta', text: '看不到图片' }, { type: 'done' }]],
      {
        providers,
        loadReference: async (id) => ({
          id,
          png: Buffer.from([1]),
          width: 10,
          height: 10,
          name: 'ref.png'
        })
      }
    )
    h.repo.saveAsset(h.workspaceId, {
      id: 'ref2',
      name: 'ref.png',
      mime: 'image/png',
      size: 1,
      kind: 'image',
      createdAt: new Date().toISOString()
    })

    h.agent.send({
      workspaceId: h.workspaceId,
      content: '按参考图做',
      baseRevision: 0,
      mode: 'plan',
      referenceAssetId: 'ref2'
    })
    await vi.waitFor(() => {
      expect(
        h.repo.listMessages(h.workspaceId).some((item) => item.role === 'assistant')
      ).toBe(true)
    })

    const systemPrompt = String(
      (h.calls[0]?.options as { systemPrompt?: string } | undefined)?.systemPrompt
    )
    expect(systemPrompt).toContain('未找到可用视觉模型')
    const status = h.streamPushes
      .map((push) => push.event)
      .filter((event) => event.type === 'vision-status')
      .at(-1)
    expect(status).toMatchObject({ status: 'unavailable' })
    // 没有视觉目标时不应贸然调用 describe（这里是 upload）。
    expect(h.upload).not.toHaveBeenCalled()
    expect(h.calls.length).toBe(1)
  })

  it('auto-selects a configured vision model from the provider catalog', async () => {
    const providers: ProviderInfo[] = [
      {
        id: 'openai',
        label: 'OpenAI',
        adapter: 'openai',
        defaultBaseUrl: null,
        requiresKey: true,
        hasKey: true,
        models: [{ id: 'gpt-4o', capabilities: ['text', 'vision'] }],
        lastValidatedAt: null
      }
    ]
    const h = harness(
      [() => [{ type: 'text-delta', text: '按图布局' }, { type: 'done' }]],
      {
        providers,
        visionResult: { text: '深色登录页，左侧插画' },
        loadReference: async (id) => ({
          id,
          png: Buffer.from([1]),
          width: 10,
          height: 10,
          name: 'ref.png'
        })
      }
    )
    h.repo.saveAsset(h.workspaceId, {
      id: 'ref3',
      name: 'ref.png',
      mime: 'image/png',
      size: 1,
      kind: 'image',
      createdAt: new Date().toISOString()
    })

    h.agent.send({
      workspaceId: h.workspaceId,
      content: '按参考图做',
      baseRevision: 0,
      mode: 'plan',
      referenceAssetId: 'ref3'
    })
    await vi.waitFor(() => {
      expect(
        h.repo.listMessages(h.workspaceId).some((item) => item.role === 'assistant')
      ).toBe(true)
    })

    const systemPrompt = String(
      (h.calls[0]?.options as { systemPrompt?: string } | undefined)?.systemPrompt
    )
    expect(systemPrompt).toContain('深色登录页')
    const status = h.streamPushes
      .map((push) => push.event)
      .filter((event) => event.type === 'vision-status')
      .at(-1)
    expect(status).toMatchObject({
      status: 'ok',
      providerId: 'openai',
      model: 'gpt-4o',
      source: 'auto'
    })
  })

  it('maps a DeepSeek label to its id and uses the configured chat model', async () => {
    const providers: ProviderInfo[] = [
      {
        id: 'deepseek',
        label: 'DeepSeek',
        adapter: 'openai-compatible',
        defaultBaseUrl: 'https://api.deepseek.com/v1',
        requiresKey: true,
        hasKey: true,
        models: [
          {
            id: 'deepseek-flash',
            label: 'DeepSeek-V4.1-Flash',
            capabilities: ['text', 'tools']
          },
          {
            id: 'deepseek-v4-pro',
            label: 'DeepSeek-V4-Pro',
            capabilities: ['text', 'tools', 'vision']
          }
        ],
        lastValidatedAt: '2026-01-01T00:00:00.000Z'
      }
    ]
    const h = harness(
      [() => [{ type: 'text-delta', text: '按图布局' }, { type: 'done' }]],
      {
        providers,
        visionResult: { text: '深色仪表盘，左侧导航' },
        loadReference: async (id) => ({
          id,
          png: Buffer.from([1]),
          width: 10,
          height: 10,
          name: 'ref.png'
        })
      }
    )
    h.settings.set({
      visionToolProviderId: 'deepseek',
      visionToolModel: 'DeepSeek-V4.1-Flash'
    })
    h.repo.saveAsset(h.workspaceId, {
      id: 'ref5',
      name: 'ref.png',
      mime: 'image/png',
      size: 1,
      kind: 'image',
      createdAt: new Date().toISOString()
    })

    h.agent.send({
      workspaceId: h.workspaceId,
      content: '按参考图做',
      baseRevision: 0,
      mode: 'plan',
      referenceAssetId: 'ref5'
    })
    await vi.waitFor(() => {
      expect(
        h.repo.listMessages(h.workspaceId).some((item) => item.role === 'assistant')
      ).toBe(true)
    })

    const systemPrompt = String(
      (h.calls[0]?.options as { systemPrompt?: string } | undefined)?.systemPrompt
    )
    expect(systemPrompt).toContain('深色仪表盘')
    const status = h.streamPushes
      .map((push) => push.event)
      .filter(
        (event) => event.type === 'vision-status' && event.scope === 'reference'
      )
      .at(-1)
    expect(status).toMatchObject({
      status: 'ok',
      providerId: 'deepseek',
      model: 'deepseek-flash',
      source: 'setting'
    })
  })

  it('drops stale vision failures from history after a successful analysis', async () => {
    const h = harness(
      [() => [{ type: 'text-delta', text: '已读取参考图' }, { type: 'done' }]],
      {
        visionResult: { text: '深色登录页，左侧插画，右侧表单' },
        loadReference: async (id) => ({
          id,
          png: Buffer.from([1]),
          width: 10,
          height: 10,
          name: 'ref.png'
        })
      }
    )
    h.settings.set({
      visionToolProviderId: 'openai',
      visionToolModel: 'gpt-4o'
    })
    h.repo.saveAsset(h.workspaceId, {
      id: 'ref-history',
      name: 'ref.png',
      mime: 'image/png',
      size: 1,
      kind: 'image',
      createdAt: new Date().toISOString()
    })
    h.repo.addMessage(h.workspaceId, 'assistant', '参考图：未找到可用视觉模型。')

    h.agent.send({
      workspaceId: h.workspaceId,
      content: '识别参考图',
      baseRevision: 0,
      mode: 'plan',
      referenceAssetId: 'ref-history'
    })
    await vi.waitFor(() => {
      expect(
        h.repo
          .listMessages(h.workspaceId)
          .filter((item) => item.role === 'assistant').length
      ).toBeGreaterThan(1)
    })

    const messages = (h.calls[0]?.messages ?? []) as Array<{
      role: string
      content: string
    }>
    expect(
      messages.some(
        (message) =>
          message.role === 'assistant' &&
          message.content.includes('未找到可用视觉模型')
      )
    ).toBe(false)
    const systemPrompt = String(
      (h.calls[0]?.options as { systemPrompt?: string } | undefined)?.systemPrompt
    )
    expect(systemPrompt).toContain('不要声称你看不到图片')
    expect(systemPrompt).toContain('深色登录页')
  })

  it('treats a refusal description as a failed analysis', async () => {
    const h = harness(
      [() => [{ type: 'text-delta', text: '没有读到图片' }, { type: 'done' }]],
      {
        visionResult: { text: '我无法查看图片，请重新上传。' },
        loadReference: async (id) => ({
          id,
          png: Buffer.from([1]),
          width: 10,
          height: 10,
          name: 'ref.png'
        })
      }
    )
    h.settings.set({
      visionToolProviderId: 'openai',
      visionToolModel: 'gpt-4o'
    })
    h.repo.saveAsset(h.workspaceId, {
      id: 'ref-refusal',
      name: 'ref.png',
      mime: 'image/png',
      size: 1,
      kind: 'image',
      createdAt: new Date().toISOString()
    })

    h.agent.send({
      workspaceId: h.workspaceId,
      content: '识别参考图',
      baseRevision: 0,
      mode: 'plan',
      referenceAssetId: 'ref-refusal'
    })
    await vi.waitFor(() => {
      expect(
        h.repo.listMessages(h.workspaceId).some((item) => item.role === 'assistant')
      ).toBe(true)
    })

    const systemPrompt = String(
      (h.calls[0]?.options as { systemPrompt?: string } | undefined)?.systemPrompt
    )
    expect(systemPrompt).toContain('参考图分析失败')
    expect(systemPrompt).not.toContain('参考图分析（')
    const status = h.streamPushes
      .map((push) => push.event)
      .filter(
        (event) => event.type === 'vision-status' && event.scope === 'reference'
      )
      .at(-1)
    expect(status).toMatchObject({
      status: 'failed',
      providerId: 'openai',
      model: 'gpt-4o'
    })
  })

  it('retries with the auto target when the manual vision target fails', async () => {
    const providers: ProviderInfo[] = [
      {
        id: 'openai',
        label: 'OpenAI',
        adapter: 'openai',
        defaultBaseUrl: null,
        requiresKey: true,
        hasKey: true,
        models: [{ id: 'gpt-4o', capabilities: ['text', 'vision'] }],
        lastValidatedAt: '2026-01-01T00:00:00.000Z'
      }
    ]
    const h = harness(
      [() => [{ type: 'text-delta', text: '按图布局' }, { type: 'done' }]],
      {
        providers,
        loadReference: async (id) => ({
          id,
          png: Buffer.from([1]),
          width: 10,
          height: 10,
          name: 'ref.png'
        })
      }
    )
    h.settings.set({
      visionToolProviderId: 'openai',
      visionToolModel: 'bad-relay-vl'
    })
    h.upload
      .mockRejectedValueOnce(new Error('invalid model'))
      .mockResolvedValueOnce({ text: '回退后的参考图描述' })
    h.repo.saveAsset(h.workspaceId, {
      id: 'ref4',
      name: 'ref.png',
      mime: 'image/png',
      size: 1,
      kind: 'image',
      createdAt: new Date().toISOString()
    })

    h.agent.send({
      workspaceId: h.workspaceId,
      content: '按参考图做',
      baseRevision: 0,
      mode: 'plan',
      referenceAssetId: 'ref4'
    })
    await vi.waitFor(() => {
      expect(
        h.repo.listMessages(h.workspaceId).some((item) => item.role === 'assistant')
      ).toBe(true)
    })

    const systemPrompt = String(
      (h.calls[0]?.options as { systemPrompt?: string } | undefined)?.systemPrompt
    )
    expect(systemPrompt).toContain('回退后的参考图描述')
    const status = h.streamPushes
      .map((push) => push.event)
      .filter((event) => event.type === 'vision-status')
      .at(-1)
    expect(status).toMatchObject({
      status: 'ok',
      providerId: 'openai',
      model: 'gpt-4o',
      source: 'auto',
      message: '手动识图模型调用失败，已自动切换。'
    })
  })

  it('reports partial canvas image failures as failed', async () => {
    const h = harness(
      [() => [{ type: 'text-delta', text: '按图片调整' }, { type: 'done' }]],
      {
        loadReference: async (id) => ({
          id,
          png: Buffer.from([1]),
          width: 10,
          height: 10,
          name: 'layer.png'
        })
      }
    )
    h.settings.set({
      visionToolProviderId: 'openai',
      visionToolModel: 'gpt-4o'
    })
    const assets: CanvasAsset[] = ['assetA', 'assetB'].map((id) => ({
      id,
      name: `${id}.png`,
      kind: 'image',
      uri: `weiagent-media://media/${id}`,
      width: 200,
      height: 200,
      mime: 'image/png',
      createdAt: new Date().toISOString()
    }))
    for (const asset of assets) {
      h.repo.saveAsset(h.workspaceId, {
        id: asset.id,
        name: asset.name ?? asset.id,
        mime: asset.mime,
        size: 1,
        kind: 'image',
        createdAt: asset.createdAt
      })
    }
    h.upload
      .mockRejectedValueOnce(new Error('rate limited'))
      .mockResolvedValueOnce({ text: '第二张图片的描述' })
    let doc = createCanvasDocument(800, 600)
    for (const [index, asset] of assets.entries()) {
      doc = addAsset(doc, asset)
      doc = addLayer(
        doc,
        createImageLayer(`layer${index}`, asset.id, {
          transform: { x: index * 200, y: 0, width: 200, height: 200 }
        })
      )
    }
    h.repo.saveCanvas(h.workspaceId, doc, 0)

    h.agent.send({
      workspaceId: h.workspaceId,
      content: '按画布图片调整布局',
      baseRevision: 1,
      mode: 'plan'
    })
    await vi.waitFor(() => {
      expect(
        h.repo.listMessages(h.workspaceId).some((item) => item.role === 'assistant')
      ).toBe(true)
    })

    const systemPrompt = String(
      (h.calls[0]?.options as { systemPrompt?: string } | undefined)?.systemPrompt
    )
    expect(systemPrompt).toContain('第二张图片的描述')
    expect(systemPrompt).toContain('识别失败')
    const status = h.streamPushes
      .map((push) => push.event)
      .filter(
        (event) => event.type === 'vision-status' && event.scope === 'canvas'
      )
      .at(-1)
    expect(status).toMatchObject({
      status: 'failed',
      message: expect.stringContaining('1 张画布图片识别失败')
    })
  })

  it('automatically describes canvas image layers', async () => {
    const h = harness(
      [() => [{ type: 'text-delta', text: '按图片调整' }, { type: 'done' }]],
      {
        visionResult: { text: '蓝色背景的登录页' },
        loadReference: async (id) => ({
          id,
          png: Buffer.from([1]),
          width: 10,
          height: 10,
          name: 'layer.png'
        })
      }
    )
    h.settings.set({
      visionToolProviderId: 'openai',
      visionToolModel: 'gpt-4o'
    })
    const asset: CanvasAsset = {
      id: 'asset1',
      name: 'login.jpg',
      kind: 'image',
      uri: 'weiagent-media://media/asset1',
      width: 400,
      height: 300,
      mime: 'image/jpeg',
      createdAt: new Date().toISOString()
    }
    h.repo.saveAsset(h.workspaceId, {
      id: asset.id,
      name: asset.name ?? 'login.jpg',
      mime: asset.mime,
      size: 1,
      kind: 'image',
      createdAt: asset.createdAt
    })
    let doc = createCanvasDocument(800, 600)
    doc = addAsset(doc, asset)
    doc = addLayer(
      doc,
      createImageLayer('layer1', asset.id, {
        transform: { x: 0, y: 0, width: 400, height: 300 }
      })
    )
    h.repo.saveCanvas(h.workspaceId, doc, 0)

    h.agent.send({
      workspaceId: h.workspaceId,
      content: '按画布图片调整布局',
      baseRevision: 1,
      mode: 'plan'
    })
    await vi.waitFor(() => {
      expect(
        h.repo.listMessages(h.workspaceId).some((item) => item.role === 'assistant')
      ).toBe(true)
    })

    const systemPrompt = String(
      (h.calls[0]?.options as { systemPrompt?: string } | undefined)?.systemPrompt
    )
    expect(systemPrompt).toContain('【画布图片内容】')
    expect(systemPrompt).toContain('蓝色背景的登录页')
    const status = h.streamPushes
      .map((push) => push.event)
      .filter(
        (event) => event.type === 'vision-status' && event.scope === 'canvas'
      )
      .at(-1)
    expect(status).toMatchObject({ status: 'ok' })
  })

  it('rejects a reference image from another workspace', async () => {
    const h = harness([() => [{ type: 'done' }]])
    expect(() =>
      h.agent.send({
        workspaceId: h.workspaceId,
        content: '照这个做',
        baseRevision: 0,
        referenceAssetId: 'missing'
      })
    ).toThrow(/参考图/)
  })

  it('forwards image attachments to the sidecar and persists them', async () => {
    const h = harness([
      () => [{ type: 'text-delta', text: '已查看图片' }, { type: 'done' }]
    ])
    const attachmentId = 'a'.repeat(32)
    h.repo.saveAsset(h.workspaceId, {
      id: attachmentId,
      name: 'ref.png',
      mime: 'image/png',
      size: 10,
      kind: 'image',
      createdAt: '2026-01-01'
    })

    h.agent.send({
      workspaceId: h.workspaceId,
      content: '',
      baseRevision: 0,
      attachmentIds: [attachmentId]
    })
    await vi.waitFor(() => {
      expect(
        h.repo.listMessages(h.workspaceId).some((item) => item.role === 'assistant')
      ).toBe(true)
    })

    const user = h.repo
      .listMessages(h.workspaceId)
      .find((item) => item.role === 'user')
    expect(user?.attachmentIds).toEqual([attachmentId])
    expect(user?.content).toContain('图片')

    const sent = (
      (h.calls[0]?.messages as Array<Record<string, unknown>> | undefined) ?? []
    ).find((message) => message.role === 'user')
    expect(sent?.attachmentIds).toEqual([attachmentId])
  })

  it('rejects image attachments from another workspace', () => {
    const h = harness([() => [{ type: 'done' }]])
    expect(() =>
      h.agent.send({
        workspaceId: h.workspaceId,
        content: '看图',
        baseRevision: 0,
        attachmentIds: ['f'.repeat(32)]
      })
    ).toThrow(/图片附件/)
  })

  it('maps sidecar vision-status events to the attachment scope', async () => {
    const h = harness([
      () => [
        { type: 'vision-status', status: 'describing' },
        { type: 'vision-status', status: 'done' },
        { type: 'text-delta', text: '识别完成' },
        { type: 'done' }
      ]
    ])
    const attachmentId = 'b'.repeat(32)
    h.repo.saveAsset(h.workspaceId, {
      id: attachmentId,
      name: 'paste.png',
      mime: 'image/png',
      size: 10,
      kind: 'image',
      createdAt: '2026-01-01'
    })
    h.agent.send({
      workspaceId: h.workspaceId,
      content: '看看这张',
      baseRevision: 0,
      attachmentIds: [attachmentId]
    })
    await vi.waitFor(() => {
      expect(
        h.streamPushes.some((push) => push.event.type === 'vision-status')
      ).toBe(true)
    })
    const statuses = h.streamPushes
      .map((push) => push.event)
      .filter((event) => event.type === 'vision-status')
    expect(statuses[0]).toMatchObject({ scope: 'attachment', status: 'analyzing' })
    expect(statuses.at(-1)).toMatchObject({ scope: 'attachment', status: 'ok' })
  })

  it('injects default-enabled skills into the workbench system prompt', async () => {
    const h = harness([
      () => [{ type: 'text-delta', text: '完成' }, { type: 'done' }]
    ])
    h.skills.save(
      {
        name: '默认技能',
        instructions: 'DEFAULT_SKILL_MARKER 请用三点式回答。',
        enabledByDefault: true
      },
      'manual'
    )
    h.agent.send({ workspaceId: h.workspaceId, content: '做点东西', baseRevision: 0 })
    await vi.waitFor(() => {
      expect(
        h.repo.listMessages(h.workspaceId).some((item) => item.role === 'assistant')
      ).toBe(true)
    })
    const prompt = String(
      (h.calls[0]?.options as { systemPrompt?: string } | undefined)?.systemPrompt
    )
    expect(prompt).toContain('【已启用技能】')
    expect(prompt).toContain('DEFAULT_SKILL_MARKER')
    // 模式提示在技能之前，技能不覆盖 AUTO_PROMPT。
    expect(prompt.indexOf('工作流：')).toBeLessThan(prompt.indexOf('【已启用技能】'))
  })

  it('uses the workspace explicit skill selection instead of defaults', async () => {
    const h = harness([
      () => [{ type: 'text-delta', text: '完成' }, { type: 'done' }]
    ])
    const defaultSkill = h.skills.save(
      { name: '默认A', instructions: 'SKILL_A_MARKER', enabledByDefault: true },
      'manual'
    )
    const selected = h.skills.save(
      { name: '选中B', instructions: 'SKILL_B_MARKER' },
      'manual'
    )
    h.repo.setSkills(h.workspaceId, [selected.id])
    h.agent.send({ workspaceId: h.workspaceId, content: '做点东西', baseRevision: 0 })
    await vi.waitFor(() => {
      expect(
        h.repo.listMessages(h.workspaceId).some((item) => item.role === 'assistant')
      ).toBe(true)
    })
    const prompt = String(
      (h.calls[0]?.options as { systemPrompt?: string } | undefined)?.systemPrompt
    )
    expect(prompt).toContain('SKILL_B_MARKER')
    expect(prompt).not.toContain('SKILL_A_MARKER')
    expect(defaultSkill.enabledByDefault).toBe(true)
  })

  it('sends no skill section when the workspace explicitly selects none', async () => {
    const h = harness([
      () => [{ type: 'text-delta', text: '完成' }, { type: 'done' }]
    ])
    h.skills.save(
      { name: '默认A', instructions: 'SKILL_A_MARKER', enabledByDefault: true },
      'manual'
    )
    h.repo.setSkills(h.workspaceId, [])
    h.agent.send({ workspaceId: h.workspaceId, content: '做点东西', baseRevision: 0 })
    await vi.waitFor(() => {
      expect(
        h.repo.listMessages(h.workspaceId).some((item) => item.role === 'assistant')
      ).toBe(true)
    })
    const prompt = String(
      (h.calls[0]?.options as { systemPrompt?: string } | undefined)?.systemPrompt
    )
    expect(prompt).not.toContain('【已启用技能】')
    expect(prompt).not.toContain('SKILL_A_MARKER')
  })

  it('truncates large canvas summaries while keeping the top layers', () => {
    const header = [
      '画布 1280x2080，背景 #ffffff',
      '当前无选区',
      '图层（底→顶，共 100 层）：'
    ]
    const layers = Array.from(
      { length: 100 },
      (_, index) => `  - #${index} l_${index} 层${index} [text] box=0,${index},100x20`
    )
    const text = [...header, ...layers].join('\n')
    const out = limitCanvasSummary(text, 800)
    expect(out.length).toBeLessThanOrEqual(800)
    expect(out).toContain('画布 1280x2080')
    expect(out).toContain('canvas_state')
    // 顶层（尾部）保留，底层被省略。
    expect(out).toContain('层99')
    expect(out).not.toContain('层0 ')
  })

  it('injects skills even when the canvas summary is huge', async () => {
    const h = harness([
      () => [{ type: 'text-delta', text: '完成' }, { type: 'done' }]
    ])
    let doc = createCanvasDocument(1280, 2080)
    for (let index = 0; index < 180; index += 1) {
      doc = addLayer(
        doc,
        createTextLayer(`t${index}`, `第 ${index} 层文本 ${'内容'.repeat(30)}`, {
          transform: { x: 10, y: index * 10, width: 400, height: 20 }
        })
      )
    }
    const saved = h.repo.saveCanvas(h.workspaceId, doc, 0)
    expect(saved.ok).toBe(true)
    h.skills.save(
      {
        name: '默认技能',
        instructions: 'DEFAULT_SKILL_MARKER 画布很大时也必须生效。',
        enabledByDefault: true
      },
      'manual'
    )
    h.agent.send({
      workspaceId: h.workspaceId,
      content: '做点东西',
      baseRevision: saved.ok ? saved.revision : 0
    })
    await vi.waitFor(() => {
      expect(
        h.repo.listMessages(h.workspaceId).some((item) => item.role === 'assistant')
      ).toBe(true)
    })
    const prompt = String(
      (h.calls[0]?.options as { systemPrompt?: string } | undefined)?.systemPrompt
    )
    expect(prompt).toContain('【技能生效】')
    expect(prompt).toContain('【已启用技能】')
    expect(prompt).toContain('DEFAULT_SKILL_MARKER')
    expect(prompt).toContain('canvas_state')
    // 紧凑摘要保留全部图层：首层与末层都应在上下文中。
    expect(prompt).toContain('t0 ')
    expect(prompt).toContain('t179 ')
    expect(prompt.length).toBeLessThan(60_000)
  })

  it('detects edit-intent requests but not pure questions', () => {
    expect(looksLikeEditRequest('优化布局，卡片间隙有问题')).toBe(true)
    expect(looksLikeEditRequest('继续执行')).toBe(true)
    expect(looksLikeEditRequest('布局有什么问题？')).toBe(false)
    expect(looksLikeEditRequest('我现在拥有哪些技能')).toBe(false)
  })

  it('nudges edit-intent requests that only read the canvas', async () => {
    const h = harness([
      () => [
        {
          type: 'tool-handoff',
          calls: [{ id: 's1', name: 'canvas_state', arguments: '{}' }],
          results: [],
          assistantText: ''
        },
        { type: 'done' }
      ],
      () => [{ type: 'done' }],
      () => [{ type: 'done' }]
    ])
    h.agent.send({
      workspaceId: h.workspaceId,
      content: '优化布局，卡片间隙有问题',
      baseRevision: 0
    })
    await vi.waitFor(() => {
      expect(
        h.repo.listMessages(h.workspaceId).some((item) => item.role === 'assistant')
      ).toBe(true)
    })
    expect(h.calls.length).toBe(3)
    const nudgeMessages =
      (h.calls[1]?.messages as Array<Record<string, unknown>> | undefined) ?? []
    expect(
      nudgeMessages.some(
        (message) =>
          message.role === 'user' && String(message.content).includes('实际修改画布')
      )
    ).toBe(true)
    const assistant = h.repo
      .listMessages(h.workspaceId)
      .find((item) => item.role === 'assistant')
    expect(assistant?.content).toContain('本轮只读取了画布')
    expect(assistant?.content).not.toContain('已完成')
    expect(h.canvasPushes).toEqual([])
  })

  it('marks unmodified completion claims on edit requests', async () => {
    const h = harness([
      () => [
        {
          type: 'tool-handoff',
          calls: [{ id: 's1', name: 'canvas_state', arguments: '{}' }],
          results: [],
          assistantText: ''
        },
        { type: 'done' }
      ],
      () => [{ type: 'text-delta', text: '已完成布局优化' }, { type: 'done' }],
      () => [{ type: 'done' }]
    ])
    h.agent.send({
      workspaceId: h.workspaceId,
      content: '优化布局，卡片间隙有问题',
      baseRevision: 0
    })
    await vi.waitFor(() => {
      expect(
        h.repo.listMessages(h.workspaceId).some((item) => item.role === 'assistant')
      ).toBe(true)
    })
    const assistant = h.repo
      .listMessages(h.workspaceId)
      .find((item) => item.role === 'assistant')
    expect(assistant?.content).toContain('本轮没有检测到任何画布修改')
    expect(assistant?.content).toContain('已完成布局优化')
    expect(h.canvasPushes).toEqual([])
  })

  it('records failed internal tool results truthfully', async () => {
    const h = harness([
      () => [
        {
          type: 'tool-handoff',
          calls: [{ id: 'g1', name: 'generate_image', arguments: '{}' }],
          results: [
            {
              callId: 'g1',
              name: 'generate_image',
              content: JSON.stringify({
                ok: false,
                error: { code: 'generation_failed', message: '上游失败' }
              })
            }
          ],
          assistantText: ''
        },
        { type: 'done' }
      ],
      () => [{ type: 'done' }]
    ])
    h.agent.send({ workspaceId: h.workspaceId, content: '画一张图', baseRevision: 0 })
    await vi.waitFor(() => {
      expect(
        h.repo.listMessages(h.workspaceId).some((item) => item.role === 'assistant')
      ).toBe(true)
    })
    const assistant = h.repo
      .listMessages(h.workspaceId)
      .find((item) => item.role === 'assistant')
    expect(assistant?.tools?.[0]?.status).toBe('failed')
    expect(assistant?.tools?.[0]?.error).toContain('上游失败')
    expect(assistant?.content).toContain('本轮没有成功修改画布')
    expect(h.canvasPushes).toEqual([])
  })

  it('treats generate_image without an attachment as failed', async () => {
    const h = harness([
      () => [
        {
          type: 'tool-handoff',
          calls: [{ id: 'g1', name: 'generate_image', arguments: '{}' }],
          results: [
            {
              callId: 'g1',
              name: 'generate_image',
              content: JSON.stringify({ ok: true, note: 'no attachment' })
            }
          ],
          assistantText: ''
        },
        { type: 'done' }
      ],
      () => [{ type: 'done' }]
    ])
    h.agent.send({ workspaceId: h.workspaceId, content: '画一张图', baseRevision: 0 })
    await vi.waitFor(() => {
      expect(
        h.repo.listMessages(h.workspaceId).some((item) => item.role === 'assistant')
      ).toBe(true)
    })
    const assistant = h.repo
      .listMessages(h.workspaceId)
      .find((item) => item.role === 'assistant')
    expect(assistant?.tools?.[0]?.status).toBe('failed')
    expect(assistant?.tools?.[0]?.error).toContain('没有返回可用附件')
    expect(h.canvasPushes).toEqual([])
  })

  it('registers a successful generated image and marks the tool succeeded', async () => {
    const h = harness([
      () => [
        {
          type: 'tool-handoff',
          calls: [{ id: 'g1', name: 'generate_image', arguments: '{}' }],
          results: [
            {
              callId: 'g1',
              name: 'generate_image',
              content: JSON.stringify({
                ok: true,
                attachmentId: 'img_1',
                name: 'x.png',
                mime: 'image/png',
                size: 10
              })
            }
          ],
          assistantText: ''
        },
        { type: 'done' }
      ],
      () => [{ type: 'done' }],
      () => [{ type: 'text-delta', text: '核对通过' }, { type: 'done' }]
    ])
    h.agent.send({ workspaceId: h.workspaceId, content: '画一张图', baseRevision: 0 })
    await vi.waitFor(() => {
      expect(h.canvasPushes.length).toBe(1)
    })
    const assistant = h.repo
      .listMessages(h.workspaceId)
      .find((item) => item.role === 'assistant')
    expect(assistant?.tools?.[0]?.status).toBe('succeeded')
    expect(h.repo.get(h.workspaceId)?.canvas.assets['img_1']).toBeTruthy()
    expect(assistant?.content).toContain('已完成以下画布操作')
  })
})
