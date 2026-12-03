/**
 * 工作台面板宽度的会话记忆。
 *
 * 使用 sessionStorage：跨导航切换与渲染刷新保留，关闭窗口/应用后清空。
 * 只保存用户拖拽过的像素宽度；没有记录时由布局使用默认值。
 */
export interface WorkspaceLayoutMemory {
  /** 左侧对话栏宽度。 */
  left: number | null
  /** 代码文件树宽度。 */
  codeTree: number | null
  /** 画布图层栏宽度。 */
  layer: number | null
}

const STORAGE_KEY = 'weiagent.workspace.layout'

const EMPTY: WorkspaceLayoutMemory = {
  left: null,
  codeTree: null,
  layer: null
}

/** 安全访问 sessionStorage（渲染层正常存在，测试/异常环境下回退 null）。 */
function storage(): Storage | null {
  try {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage
  } catch {
    return null
  }
}

function toWidth(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : null
}

function read(): WorkspaceLayoutMemory {
  const target = storage()
  if (!target) return { ...EMPTY }
  try {
    const raw = target.getItem(STORAGE_KEY)
    if (!raw) return { ...EMPTY }
    const parsed = JSON.parse(raw) as Partial<WorkspaceLayoutMemory>
    return {
      left: toWidth(parsed.left),
      codeTree: toWidth(parsed.codeTree),
      layer: toWidth(parsed.layer)
    }
  } catch {
    return { ...EMPTY }
  }
}

function write(memory: WorkspaceLayoutMemory): void {
  const target = storage()
  if (!target) return
  try {
    target.setItem(STORAGE_KEY, JSON.stringify(memory))
  } catch {
    // 存储被禁用/配额满时静默回退，不影响拖拽本身。
  }
}

/** 当前窗口会话的工作台布局宽度。 */
export const layoutMemory = {
  getLeft: (): number | null => read().left,
  setLeft: (width: number): void => write({ ...read(), left: width }),
  getCodeTree: (): number | null => read().codeTree,
  setCodeTree: (width: number): void => write({ ...read(), codeTree: width }),
  getLayer: (): number | null => read().layer,
  setLayer: (width: number): void => write({ ...read(), layer: width })
}
