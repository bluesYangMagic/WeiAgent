/**
 * 工作区终端。
 *
 * 命令在用户选定目录下执行，执行前必须由主进程弹出原生确认框；输出通过
 * IPC 流式推送。没有 PTY，因此交互式程序（vim/top）不适用。
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { dialog, type BrowserWindow } from 'electron'
import type { CodeOutputPush } from '@shared/domain/workspace'

/** 单次运行的总超时。 */
const TIMEOUT_MS = 120_000
/** 输出上限；超过后停止推送但继续排空。 */
const MAX_OUTPUT_BYTES = 1024 * 1024
/** 发送 SIGTERM 后等待多久再 SIGKILL。 */
const KILL_GRACE_MS = 3000

/** 允许透传给子进程的环境变量（白名单，避免带出密钥）。 */
const ENV_ALLOWLIST = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TMPDIR',
  'TEMP',
  'TMP',
  'TERM',
  'PWD',
  'SystemRoot',
  'ComSpec',
  'PATHEXT',
  'WINDIR',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'HOMEDRIVE',
  'HOMEPATH'
]

interface ActiveRun {
  child: ChildProcess
  timedOut: boolean
  truncated: boolean
}

/** 构造最小环境变量集合。 */
function sanitizedEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const key of ENV_ALLOWLIST) {
    const value = process.env[key]
    if (value !== undefined) env[key] = value
  }
  env.TERM = env.TERM ?? 'dumb'
  return env
}

/** 终止整个进程组，覆盖 shell 派生的孙进程。 */
function killTree(child: ChildProcess): void {
  if (child.exitCode !== null) return
  if (process.platform === 'win32') {
    // Windows 没有进程组信号；尽力终止直接子进程。
    child.kill()
    return
  }
  const pid = child.pid
  if (!pid) return
  try {
    process.kill(-pid, 'SIGTERM')
  } catch {
    child.kill('SIGTERM')
  }
  const timer = setTimeout(() => {
    try {
      process.kill(-pid, 'SIGKILL')
    } catch {
      child.kill('SIGKILL')
    }
  }, KILL_GRACE_MS)
  timer.unref()
}

/** 终端服务。 */
export class TerminalService {
  private readonly runs = new Map<string, ActiveRun>()

  constructor(private readonly broadcast: (push: CodeOutputPush) => void) {}

  /**
   * 经确认后启动命令；立即返回 runId，输出与终态通过广播推送。
   */
  async start(
    window: BrowserWindow | null,
    root: string,
    command: string,
    workspaceId: string
  ): Promise<{ runId: string } | { cancelled: true }> {
    const trimmed = command.trim()
    if (!trimmed) throw new Error('命令不能为空')
    if (trimmed.length > 2000) throw new Error('命令过长')

    const options: Electron.MessageBoxOptions = {
      type: 'warning',
      buttons: ['运行', '取消'],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
      title: '确认执行命令',
      message: '在代码工作区执行命令？',
      detail: `${trimmed}\n\n工作目录：${root}\n\n命令不在沙箱内运行，请确认内容可信。`
    }
    const confirmation = window
      ? await dialog.showMessageBox(window, options)
      : await dialog.showMessageBox(options)
    if (confirmation.response !== 0) return { cancelled: true }

    const runId = randomUUID()
    const isWindows = process.platform === 'win32'
    const shell = isWindows
      ? (process.env.ComSpec ?? 'cmd.exe')
      : (process.env.SHELL || '/bin/sh')
    const args = isWindows ? ['/d', '/s', '/c', trimmed] : ['-c', trimmed]

    const child = spawn(shell, args, {
      cwd: root,
      env: sanitizedEnv(),
      detached: !isWindows,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    const run: ActiveRun = { child, timedOut: false, truncated: false }
    this.runs.set(runId, run)

    let written = 0
    const emit = (stream: 'stdout' | 'stderr', chunk: Buffer): void => {
      if (written >= MAX_OUTPUT_BYTES) {
        run.truncated = true
        return
      }
      const text = chunk.toString('utf8')
      const remaining = MAX_OUTPUT_BYTES - written
      const slice = text.slice(0, remaining)
      written += Buffer.byteLength(slice, 'utf8')
      if (slice) {
        this.broadcast({ workspaceId, runId, kind: 'output', stream, text: slice })
      }
      if (slice.length < text.length) run.truncated = true
    }

    child.stdout?.on('data', (chunk: Buffer) => emit('stdout', chunk))
    child.stderr?.on('data', (chunk: Buffer) => emit('stderr', chunk))
    child.on('error', (error) => {
      this.broadcast({
        workspaceId,
        runId,
        kind: 'output',
        stream: 'system',
        text: `无法启动命令：${error.message}`
      })
    })

    const timer = setTimeout(() => {
      run.timedOut = true
      killTree(child)
    }, TIMEOUT_MS)
    timer.unref()

    child.on('close', (code) => {
      clearTimeout(timer)
      this.runs.delete(runId)
      this.broadcast({
        workspaceId,
        runId,
        kind: 'exit',
        exitCode: code,
        timedOut: run.timedOut,
        truncated: run.truncated
      })
    })

    return { runId }
  }

  /** 取消一次运行。 */
  cancel(runId: string): void {
    const run = this.runs.get(runId)
    if (run) killTree(run.child)
  }

  /** 退出时终止全部运行。 */
  dispose(): void {
    for (const run of this.runs.values()) killTree(run.child)
    this.runs.clear()
  }
}
