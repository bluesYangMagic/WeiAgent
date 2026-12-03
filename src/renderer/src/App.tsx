/**
 * 应用外壳。
 *
 * 负责启动期的状态订阅与初始化、侧车异常横幅、以及三个主视图之间的切换。
 * 页面本身不直接访问网络或文件，所有能力都经 `window.api` 转交主进程。
 */
import { useEffect, type JSX } from 'react'
import { Sidebar } from './components/Sidebar'
import { ToastHost } from './components/ToastHost'
import { ChatView } from './features/chat/ChatView'
import { ProvidersView } from './features/providers/ProvidersView'
import { SettingsView } from './features/settings/SettingsView'
import { SkillsView } from './features/skills/SkillsView'
import { WorkspaceView } from './features/workspace/WorkspaceView'
import { useAppStore } from './store/app.store'
import { useChatStore } from './store/chat.store'
import { useSkillsStore } from './store/skills.store'

/** 根组件：订阅侧车状态，并在挂载时初始化两个 store。 */
export default function App(): JSX.Element {
  const booted = useAppStore((state) => state.booted)
  const view = useAppStore((state) => state.view)
  const status = useAppStore((state) => state.status)

  // 侧车状态只订阅一次；进入 ready 时立即刷新供应商列表。
  useEffect(() => {
    const unsubscribe = window.api.app.onStatus((next) => {
      useAppStore.getState().setStatus(next)
      if (next.status === 'ready') void useAppStore.getState().refreshProviders()
    })
    return unsubscribe
  }, [])

  // 先初始化应用级状态（确保供应商/设置就绪），再恢复聊天数据。
  useEffect(() => {
    void (async () => {
      await useAppStore.getState().initialize()
      await Promise.all([
        useChatStore.getState().initialize(),
        useSkillsStore.getState().load()
      ])
    })()
  }, [])

  // 主进程通过快捷键/滚轮改变缩放后推送最终值；同步到设置 store。
  useEffect(() => {
    return window.api.app.onZoom((scale) => {
      useAppStore.setState((state) => ({
        settings: { ...state.settings, uiScale: scale }
      }))
    })
  }, [])

  return (
    <div className="relative flex h-full overflow-hidden bg-void">
      {/* 纯装饰背景层，不参与交互 */}
      <div className="app-atmosphere" aria-hidden="true" />
      <div className="app-grid" aria-hidden="true" />

      {!booted ? (
        <BootScreen />
      ) : (
        <div className="relative z-10 flex h-full w-full">
          <Sidebar />
          <main className="@container flex min-w-0 flex-1 flex-col">
            {status.status === 'error' ? (
              <div className="flex items-center gap-2 border-b border-danger/25 bg-danger/10 px-3 py-2 text-xs text-danger @md:px-6">
                <span className="size-1.5 rounded-full bg-danger" />
                本地服务异常：{status.message ?? '正在自动重试…'}
              </div>
            ) : null}
            {view === 'chat' ? <ChatView /> : null}
            {view === 'workspace' ? <WorkspaceView /> : null}
            {view === 'skills' ? <SkillsView /> : null}
            {view === 'providers' ? <ProvidersView /> : null}
            {view === 'settings' ? <SettingsView /> : null}
          </main>
        </div>
      )}

      <ToastHost />
    </div>
  )
}

/** 启动画面：侧车尚未就绪时展示，随状态文案变化。 */
function BootScreen(): JSX.Element {
  const status = useAppStore((state) => state.status)
  return (
    <div className="relative z-10 flex h-full w-full flex-col items-center justify-center gap-5">
      <div className="relative flex size-16 items-center justify-center rounded-2xl border border-primary/25 bg-surface-1/70">
        <span className="font-mono text-2xl font-medium text-cyan neon-text">W</span>
        <span className="absolute inset-0 rounded-2xl border border-cyan/10" />
      </div>
      <div className="flex flex-col items-center gap-1.5">
        <h1 className="font-mono text-sm tracking-[0.35em] text-text-primary">WEIAGENT</h1>
        <p className="text-xs text-text-muted">
          {status.status === 'starting' ? '正在启动本地智能服务…' : '正在连接本地服务…'}
        </p>
      </div>
      <div className="h-px w-40 overflow-hidden bg-white/5">
        <span className="block h-px w-1/3 bg-gradient-to-r from-transparent via-primary/60 to-transparent animate-[shimmer-line_1.6s_ease-in-out_infinite]" />
      </div>
    </div>
  )
}
