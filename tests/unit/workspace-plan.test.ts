import { describe, expect, it } from 'vitest'
import {
  extractDesignSpec,
  useWorkspaceStore
} from '@renderer/store/workspace.store'

describe('extractDesignSpec', () => {
  it('reads a design-spec fenced block', () => {
    const content = [
      '计划如下：',
      '```design-spec',
      '{"canvas":{"width":1080,"height":1080},"sections":[]}',
      '```'
    ].join('\n')
    expect(extractDesignSpec(content)).toBe(
      '{"canvas":{"width":1080,"height":1080},"sections":[]}'
    )
  })

  it('accepts a plain json fence', () => {
    const content = '```json\n{"layers":[]}\n```'
    expect(extractDesignSpec(content)).toBe('{"layers":[]}')
  })

  it('falls back to bare JSON in prose', () => {
    const content = '这是 spec：{"canvas":{"width":800,"height":600}} 请执行'
    expect(extractDesignSpec(content)).toBe('{"canvas":{"width":800,"height":600}}')
  })

  it('returns null for prose-only plans and invalid JSON', () => {
    expect(extractDesignSpec('先做导航，再做 hero。')).toBeNull()
    expect(extractDesignSpec('```design-spec\n{not json}\n```')).toBeNull()
  })
})

describe('workspace vision status', () => {
  it('tracks the latest vision event and can be dismissed', () => {
    useWorkspaceStore.setState({
      activeId: 'w1',
      stream: {
        runId: 'r1',
        content: '',
        reasoning: '',
        tools: [],
        status: 'thinking'
      },
      visionStatuses: {}
    })

    const store = useWorkspaceStore.getState()
    store.handleStream({
      workspaceId: 'w1',
      runId: 'r1',
      event: {
        type: 'vision-status',
        scope: 'reference',
        status: 'analyzing'
      }
    })
    expect(useWorkspaceStore.getState().visionStatuses.reference?.status).toBe(
      'analyzing'
    )

    store.handleStream({
      workspaceId: 'w1',
      runId: 'r1',
      event: {
        type: 'vision-status',
        scope: 'reference',
        status: 'failed',
        message: '没有可用的视觉模型'
      }
    })
    expect(useWorkspaceStore.getState().visionStatuses.reference).toMatchObject({
      status: 'failed',
      message: '没有可用的视觉模型'
    })

    // 画布图片的成功状态不能覆盖参考图失败。
    store.handleStream({
      workspaceId: 'w1',
      runId: 'r1',
      event: {
        type: 'vision-status',
        scope: 'canvas',
        status: 'ok',
        providerId: 'openai',
        model: 'gpt-4o'
      }
    })
    expect(useWorkspaceStore.getState().visionStatuses.reference?.status).toBe(
      'failed'
    )
    expect(useWorkspaceStore.getState().visionStatuses.canvas?.status).toBe('ok')

    store.clearVisionStatus()
    expect(useWorkspaceStore.getState().visionStatuses).toEqual({})
  })
})
