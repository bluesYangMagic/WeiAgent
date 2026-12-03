/**
 * 本地 Python 侧车子进程的生命周期管理。
 *
 * 侧车只监听 127.0.0.1 的随机端口，并使用每次启动生成的临时 Bearer token
 * 鉴权；主进程负责启动、健康检查、异常退出后的退避重启以及退出时的终止。
 * 日志写入 userData/logs，超过阈值后轮转一次。
 */
import { spawn, type ChildProcessByStdio } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import type { Readable } from 'node:stream'
import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { app } from 'electron'
import type { SidecarStatus, SidecarStatusPush } from '@shared/domain/stream'
import { loadOrCreateMasterKey } from './secure-store'

/** 首次启动等待健康检查的总时长。 */
const HEALTH_TIMEOUT_MS = 30_000
/** 连续启动失败时的重启退避序列；耗尽后停止重试。 */
const RESTART_DELAYS_MS = [1_000, 2_000, 4_000]
/** 单个日志文件的上限，超过后轮转为 `.1`。 */
const MAX_LOG_BYTES = 5 * 1024 * 1024

/** 状态订阅者。 */
type StatusListener = (status: SidecarStatusPush) => void

/** 侧车进程管理器；应用内单例，由 `AppContext` 持有。 */
export class SidecarManager {
  /** 当前子进程；未运行或已交接给重启流程时为 null。 */
  private child: ChildProcessByStdio<null, Readable, Readable> | null = null
  /** 当前对外状态。 */
  private status: SidecarStatus = 'stopped'
  /** 错误状态下的补充说明。 */
  private statusMessage: string | undefined
  /** 状态监听器集合。 */
  private readonly listeners = new Set<StatusListener>()
  /** 是否正在主动停止；用于抑制停止期间的“意外退出”处理。 */
  private stopping = false
  /** 已连续重启次数，成功后清零。 */
  private restartAttempt = 0
  /** 待执行的重启定时器。 */
  private restartTimer: NodeJS.Timeout | null = null
  /** 本次运行监听的端口。 */
  private currentPort = 0
  /** 本次运行使用的临时鉴权 token。 */
  private currentToken = ''

  /** 侧车 HTTP 源地址。 */
  get baseUrl(): string {
    return `http://127.0.0.1:${this.currentPort}`
  }

  /** 当前进程使用的临时 token；仅主进程内部使用。 */
  get token(): string {
    return this.currentToken
  }

  /** 侧车是否已通过健康检查。 */
  get isReady(): boolean {
    return this.status === 'ready'
  }

  /** 返回可序列化的当前状态。 */
  getStatus(): SidecarStatusPush {
    return this.statusMessage
      ? { status: this.status, message: this.statusMessage }
      : { status: this.status }
  }

  /** 订阅状态变化；订阅时立即回调一次当前状态，返回取消函数。 */
  onStatus(listener: StatusListener): () => void {
    this.listeners.add(listener)
    listener(this.getStatus())
    return () => this.listeners.delete(listener)
  }

  /** 启动侧车；已在启动/就绪时直接返回。 */
  async start(): Promise<void> {
    if (this.status === 'ready' || this.status === 'starting') return
    await this.spawnSidecar()
  }

  /** 主动停止：取消待执行的重启，并确保子进程及其子进程树被终止。 */
  async stop(): Promise<void> {
    this.stopping = true
    if (this.restartTimer) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
    const child = this.child
    this.child = null
    if (!child || child.exitCode !== null) {
      this.setStatus('stopped')
      return
    }
    await this.terminate(child)
    this.setStatus('stopped')
  }

  /**
   * 实际启动流程：选端口、准备环境变量、拉起进程并等待健康检查。
   *
   * 启动失败会进入退避重启；如果旧进程仍存活，先终止它，避免端口被占用。
   */
  private async spawnSidecar(): Promise<void> {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
    this.setStatus('starting')
    const stale = this.child
    this.child = null
    if (stale && stale.exitCode === null) await this.terminate(stale)

    const port = await this.choosePort()
    // 每次启动都换 token，旧 token 随进程退出自动失效。
    const token = randomBytes(32).toString('base64url')
    const masterKey = loadOrCreateMasterKey()

    let command: { bin: string; args: string[]; cwd: string }
    try {
      command = this.resolveCommand()
    } catch (error) {
      const message = (error as Error).message
      this.setStatus('error', message)
      throw error
    }
    const dataDir = join(app.getPath('userData'), 'data')
    mkdirSync(dataDir, { recursive: true })
    mkdirSync(join(app.getPath('userData'), 'logs'), { recursive: true })

    const ffmpegPath = this.resolveFfmpeg()
    // 环境变量是配置进入侧车的唯一通道；stdin 不使用，输出全部进日志。
    const child = spawn(command.bin, command.args, {
      cwd: command.cwd,
      env: {
        ...process.env,
        PYTHONUNBUFFERED: '1',
        WEIAGENT_PORT: String(port),
        WEIAGENT_TOKEN: token,
        WEIAGENT_MASTER_KEY: masterKey,
        WEIAGENT_DATA_DIR: dataDir,
        WEIAGENT_DB_PATH: join(dataDir, 'sidecar.db'),
        ...(ffmpegPath ? { WEIAGENT_FFMPEG_PATH: ffmpegPath } : {})
      },
      stdio: ['ignore', 'pipe', 'pipe']
    })

    this.child = child
    this.currentPort = port
    this.currentToken = token
    this.stopping = false

    // 日志写入不能影响主流程，任何 IO 异常都吞掉。
    const logFile = join(app.getPath('userData'), 'logs', 'sidecar.log')
    const writeLog = (prefix: string, chunk: Buffer): void => {
      try {
        this.rotateLog(logFile)
        appendFileSync(logFile, `[${new Date().toISOString()}] ${prefix} ${chunk.toString()}`)
      } catch {
        // 日志失败不影响应用
      }
    }
    child.stdout.on('data', (chunk: Buffer) => writeLog('out', chunk))
    child.stderr.on('data', (chunk: Buffer) => writeLog('err', chunk))

    // 启动失败（例如可执行文件缺失）与运行中退出走同一套重启逻辑。
    child.once('error', (error) => {
      if (this.child !== child) return
      this.child = null
      if (this.stopping) return
      this.setStatus('error', `无法启动本地服务：${error.message}`)
      this.scheduleRestart()
    })

    child.once('exit', (code, signal) => {
      // 已交接给新进程或主动停止时，不再当作异常。
      if (this.child !== child) return
      this.child = null
      if (this.stopping) return
      this.setStatus('error', `本地服务意外退出（code=${code ?? 'null'}, signal=${signal ?? 'null'}）`)
      this.scheduleRestart()
    })

    try {
      await this.waitForHealth(port)
      if (this.child !== child) return
      this.restartAttempt = 0
      this.setStatus('ready')
    } catch (error) {
      this.setStatus('error', `本地服务启动超时：${(error as Error).message}`)
      // 进程可能仍存活（启动很慢）；确保重启不会留下占用旧端口的孤儿进程。
      if (this.child === child) {
        this.child = null
        await this.terminate(child)
      }
      this.scheduleRestart()
    }
  }

  /** 按退避序列安排下一次重启；序列耗尽后停在错误状态。 */
  private scheduleRestart(): void {
    if (this.stopping || this.restartTimer) return
    const delay = RESTART_DELAYS_MS[this.restartAttempt]
    if (delay === undefined) {
      this.setStatus('error', '本地服务多次启动失败，请查看日志或重启应用。')
      return
    }
    this.restartAttempt += 1
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null
      void this.spawnSidecar().catch(() => {
        // spawnSidecar 已经发布过状态；这里避免未处理的 Promise 拒绝。
      })
    }, delay)
  }

  /** 轮询 `/health` 直到就绪或超时；单次探测 1.5 秒、间隔 300 毫秒。 */
  private async waitForHealth(port: number): Promise<void> {
    const deadline = Date.now() + HEALTH_TIMEOUT_MS
    while (Date.now() < deadline) {
      // 进程已退出就没必要等满超时。
      if (!this.child) throw new Error('进程已退出')
      try {
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), 1_500)
        const response = await fetch(`http://127.0.0.1:${port}/health`, {
          signal: controller.signal
        })
        clearTimeout(timer)
        if (response.ok) return
      } catch {
        // 尚未就绪，继续轮询
      }
      await new Promise((resolve) => setTimeout(resolve, 300))
    }
    throw new Error('30 秒内未通过健康检查')
  }

  /** 开发模式优先固定 8000 端口（便于调试），被占用或打包后改用随机空闲端口。 */
  private async choosePort(): Promise<number> {
    if (!app.isPackaged) {
      if (await isPortFree(8000)) return 8000
    }
    return await findFreePort()
  }

  /** 解析启动命令：打包后运行 PyInstaller 产物，开发时运行虚拟环境中的 Python。 */
  private resolveCommand(): { bin: string; args: string[]; cwd: string } {
    if (app.isPackaged) {
      const sidecarDir = join(process.resourcesPath, 'sidecar')
      // 兼容 onedir 布局（可执行文件在子目录）与直接平铺两种打包结构。
      const candidates =
        process.platform === 'win32'
          ? [join(sidecarDir, 'weiagent-server', 'weiagent-server.exe'), join(sidecarDir, 'weiagent-server.exe')]
          : [join(sidecarDir, 'weiagent-server', 'weiagent-server'), join(sidecarDir, 'weiagent-server')]
      const bin = candidates.find((candidate) => existsSync(candidate))
      if (!bin) throw new Error(`未找到打包的本地服务：${candidates[0]}`)
      return { bin, args: [], cwd: sidecarDir }
    }

    const root = app.getAppPath()
    const python =
      process.platform === 'win32'
        ? join(root, 'server', '.venv', 'Scripts', 'python.exe')
        : join(root, 'server', '.venv', 'bin', 'python')
    if (!existsSync(python)) {
      throw new Error(`未找到 Python 虚拟环境：${python}。请先执行 python3 -m venv server/.venv 并安装依赖。`)
    }
    return { bin: python, args: [join(root, 'server', 'main.py')], cwd: join(root, 'server') }
  }

  /** 查找 ffmpeg：打包资源优先，开发时回退到常见安装路径；找不到返回 null。 */
  private resolveFfmpeg(): string | null {
    if (app.isPackaged) {
      const bin = join(process.resourcesPath, 'bin', 'ffmpeg', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')
      return existsSync(bin) ? bin : null
    }
    const local = join(
      app.getAppPath(),
      'resources',
      'bin',
      'ffmpeg',
      process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'
    )
    const candidates = [
      local,
      '/usr/local/bin/ffmpeg',
      '/opt/homebrew/bin/ffmpeg',
      '/usr/bin/ffmpeg'
    ]
    return candidates.find((candidate) => existsSync(candidate)) ?? null
  }

  /**
   * 终止子进程及其子进程树。
   *
   * 先礼后兵：SIGTERM 后最多等 5 秒，超时再 SIGKILL；Windows 没有 POSIX 信号，
   * 使用 `taskkill /t /f` 连子进程一起结束。
   */
  private async terminate(child: ChildProcessByStdio<null, Readable, Readable>): Promise<void> {
    await new Promise<void>((resolve) => {
      let settled = false
      const done = (): void => {
        if (settled) return
        settled = true
        resolve()
      }
      child.once('exit', done)

      if (process.platform === 'win32') {
        const killer = spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'])
        killer.once('exit', done)
      } else {
        child.kill('SIGTERM')
      }

      setTimeout(() => {
        if (settled) return
        if (process.platform === 'win32') {
          spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'])
        } else {
          child.kill('SIGKILL')
        }
        // 给 SIGKILL 一点时间生效，避免调用方永远等待。
        setTimeout(done, 1_000)
      }, 5_000)
    })
  }

  /** 日志超过上限时轮转为 `.1`（只保留一份历史）。 */
  private rotateLog(file: string): void {
    try {
      if (existsSync(file) && statSync(file).size > MAX_LOG_BYTES) {
        renameSync(file, `${file}.1`)
      }
    } catch {
      // 轮转失败不影响写入
    }
  }

  /** 更新状态并通知所有订阅者。 */
  private setStatus(status: SidecarStatus, message?: string): void {
    this.status = status
    this.statusMessage = message
    const push: SidecarStatusPush = message ? { status, message } : { status }
    for (const listener of this.listeners) listener(push)
  }
}

/** 检测指定端口在 127.0.0.1 上是否可绑定。 */
function isPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer()
    server.once('error', () => resolve(false))
    server.listen(port, '127.0.0.1', () => {
      server.close(() => resolve(true))
    })
  })
}

/** 让系统分配一个空闲端口；解析失败时以错误拒绝。 */
function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (!address || typeof address === 'string') {
        server.close()
        reject(new Error('无法分配本地端口'))
        return
      }
      const { port } = address
      server.close(() => resolve(port))
    })
  })
}
