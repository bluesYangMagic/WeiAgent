/**
 * 画布 ↔ 代码的双向工作流。
 *
 * - 画布 → 代码：让模型输出严格 JSON 文件列表，界面先审 Diff 再落盘；
 * - 代码 → 视觉校验：渲染预览截图，与画布缩略图一起交给视觉模型比对。
 */
import { basename, isAbsolute, normalize, sep } from 'node:path'
import type { CanvasDocument } from '@shared/domain/canvas'
import { summarizeAsText } from '@shared/lib/canvas-ops'
import type { GeneratedCode, GeneratedFile, PreviewResult } from '@shared/domain/workspace'
import type { ApiProxy } from './api-proxy'
import type { SettingsRepository } from '../repositories/settings.repo'
import type { WorkspaceRepository } from '../repositories/workspace.repo'
import { resolveChatOptions } from './chat-options'
import type { PreviewService } from './preview.service'
import { dataUrlToBuffer } from './preview.service'
import type { WorkspaceFilesService } from './workspace-files'

/** 单文件内容上限。 */
const MAX_FILE_CHARS = 200_000
/** 最多返回的文件数。 */
const MAX_FILES = 10

const GENERATE_PROMPT = [
  '你是资深前端工程师。请把给定的画布设计转换为可直接预览的代码。',
  '要求：',
  '1. 必须生成 index.html：自包含（CSS 内联），不使用 <script>、不引用外部网络资源；',
  '2. 也可以额外生成一个等价的 React 组件 Component.tsx（纯展示、无副作用）；',
  '3. 颜色、字号、间距、层级以画布摘要为准；',
  '4. 页面背景以画布摘要为准；没有明确深色要求时使用白色背景（#ffffff），不要额外包裹暗色容器；',
  '5. 只输出 JSON，不要 Markdown 代码块：{"files":[{"path":"index.html","content":"..."}]}'
].join('\n')

/** 从文本中提取第一个 JSON 对象。 */
function extractJson(text: string): unknown {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) throw new Error('模型未返回 JSON')
  return JSON.parse(text.slice(start, end + 1))
}

/** 校验并规范化生成的文件路径。 */
function safeRelativePath(path: string): string {
  if (!path || isAbsolute(path) || path.includes('\0')) {
    throw new Error('生成的文件路径无效')
  }
  const normalized = normalize(path).replace(/^\.\//, '')
  if (normalized.startsWith('..') || normalized.split(sep).includes('..')) {
    throw new Error('生成的文件路径超出工作区')
  }
  return normalized
}

/** 代码导出与视觉比对。 */
export class CodeExportService {
  constructor(
    private readonly workspaces: WorkspaceRepository,
    private readonly settings: SettingsRepository,
    private readonly files: WorkspaceFilesService,
    private readonly previews: PreviewService,
    private readonly api: ApiProxy
  ) {}

  private providerOf(workspaceId: string): { providerId: string; model: string } {
    const workspace = this.workspaces.get(workspaceId)
    if (!workspace) throw new Error('工作区不存在')
    const settings = this.settings.get()
    const providerId = workspace.providerId ?? settings.defaultProviderId
    const model = workspace.model ?? settings.defaultModel
    if (!providerId || !model) throw new Error('请先选择工作区使用的模型')
    return { providerId, model }
  }

  /** 收集一次无工具聊天的完整文本。 */
  private async collect(
    workspaceId: string,
    providerId: string,
    model: string,
    content: string
  ): Promise<string> {
    const settings = this.settings.get()
    const parts: string[] = []
    let failure: string | null = null
    await this.api.streamSSE('/v1/chat/completions', {
      method: 'POST',
      body: {
        conversationId: `workspace-code:${workspaceId}`,
        providerId,
        model,
        messages: [{ role: 'user', content }],
        options: resolveChatOptions(settings, undefined)
      },
      providerId,
      onEvent: (event) => {
        if (event.type === 'text-delta') parts.push(event.text)
        else if (event.type === 'error') failure = event.message
      }
    })
    if (failure) throw new Error(failure)
    return parts.join('')
  }

  /** 解析代码工作区与画布来源；两者现在独立存储。 */
  private canvasSourceOf(
    workspaceId: string,
    sourceWorkspaceId?: string
  ): CanvasDocument {
    const workspace = this.workspaces.get(workspaceId)
    if (!workspace) throw new Error('代码工作区不存在')
    if (workspace.kind !== 'code') throw new Error('当前不是代码工作区')
    if (!sourceWorkspaceId) throw new Error('请先选择一个画布工作区')
    const source = this.workspaces.get(sourceWorkspaceId)
    if (!source) throw new Error('画布工作区不存在')
    if (source.kind !== 'canvas') throw new Error('来源工作区不是画布工作区')
    return source.canvas
  }

  /** 根据画布生成组件文件（不落盘）。 */
  async generate(
    workspaceId: string,
    instructions: string,
    sourceWorkspaceId?: string
  ): Promise<GeneratedCode> {
    const canvas = this.canvasSourceOf(workspaceId, sourceWorkspaceId)
    const { providerId, model } = this.providerOf(workspaceId)
    const prompt = [
      GENERATE_PROMPT,
      '',
      `画布摘要：\n${summarizeAsText(canvas)}`,
      instructions.trim() ? `额外要求：${instructions.trim()}` : ''
    ]
      .filter(Boolean)
      .join('\n')

    const text = await this.collect(workspaceId, providerId, model, prompt)
    const parsed = extractJson(text) as { files?: unknown }
    if (!Array.isArray(parsed.files)) throw new Error('模型返回缺少 files 数组')
    const files: GeneratedFile[] = []
    for (const item of parsed.files.slice(0, MAX_FILES)) {
      if (!item || typeof item !== 'object') continue
      const recordItem = item as Record<string, unknown>
      const path = typeof recordItem.path === 'string' ? recordItem.path : ''
      const content = typeof recordItem.content === 'string' ? recordItem.content : ''
      if (!path || content.length > MAX_FILE_CHARS) continue
      files.push({ path: safeRelativePath(path), content })
    }
    if (files.length === 0) throw new Error('模型未生成可用文件')
    return { files }
  }

  /** 渲染一个工作区 HTML 文件为截图。 */
  async preview(
    workspaceId: string,
    relativePath: string,
    width = 1280,
    height = 800
  ): Promise<PreviewResult> {
    const html = this.files.readForPreview(workspaceId, relativePath)
    // 预览窗口的 CSP 已禁止脚本；这里再剥离一层，避免误加载。
    const sanitized = html.replace(/<script[\s\S]*?<\/script>/gi, '')
    return this.previews.captureHtml(sanitized, width, height, false)
  }

  /** 对比画布设计与代码预览。 */
  async compare(
    workspaceId: string,
    relativePath: string,
    sourceWorkspaceId?: string
  ): Promise<{ text: string; design: string; preview: string }> {
    const canvas = this.canvasSourceOf(workspaceId, sourceWorkspaceId)
    const settings = this.settings.get()
    const providerId = settings.visionToolProviderId
    const model = settings.visionToolModel
    if (!providerId || !model) {
      throw new Error('请先在设置中配置「图片识别工具」用于视觉比对')
    }

    const design = await this.previews.captureCanvas(canvas, {
      maxWidth: 1024,
      maxHeight: 1024
    })
    const preview = await this.preview(workspaceId, relativePath)

    const form = new FormData()
    form.append('provider_id', providerId)
    form.append('model', model)
    form.append(
      'instruction',
      '图 A 是画布设计目标，图 B 是代码实现预览。请对比布局、间距、字号、颜色与遮挡，按严重程度列出差异。'
    )
    form.append(
      'image_a',
      new Blob([new Uint8Array(dataUrlToBuffer(design.image))], { type: 'image/png' }),
      'design.png'
    )
    form.append(
      'image_b',
      new Blob([new Uint8Array(dataUrlToBuffer(preview.image))], { type: 'image/png' }),
      'preview.png'
    )
    const result = await this.api.upload<{ text: string }>(
      '/v1/vision/compare',
      form,
      undefined,
      providerId
    )
    return { text: result.text, design: design.image, preview: preview.image }
  }

  /** 供界面展示的文件名。 */
  static label(path: string): string {
    return basename(path)
  }
}

/** 让预览尺寸与画布比例一致（保留给调用方按需使用）。 */
export function fitPreviewSize(
  canvas: CanvasDocument,
  maxWidth = 1280
): { width: number; height: number } {
  const scale = Math.min(1, maxWidth / canvas.meta.width)
  return {
    width: Math.round(canvas.meta.width * scale),
    height: Math.round(canvas.meta.height * scale)
  }
}

/** 相对路径是否安全（导出给测试）。 */
export function isSafeRelativePath(path: string): boolean {
  try {
    safeRelativePath(path)
    return true
  } catch {
    return false
  }
}
