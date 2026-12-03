# WeiAgent
This is an all-in-one AI agent that integrates AI Q&amp;A, code generation, and design generation features to streamline development and design.

WeiAgent 是一款面向 macOS 与 Windows 的桌面 AI 智能体助手。它把多家大模型供应商装进一个本地桌面应用：配置 API Key、流式对话、上传图片 / 文档 / 视频，并在本机完成密钥加密、附件预处理与数据持久化。

> 当前版本：`0.1.0`（M1–M4 本地版）。远程多用户模式、账号体系、自动更新与代码签名不在本版本范围内。

## 功能

- **多供应商**：OpenAI、Anthropic、Google Gemini、DeepSeek、通义千问（DashScope）、Moonshot / Kimi、智谱 GLM、OpenRouter、Ollama、自定义 OpenAI 兼容网关。
- **流式对话**：文本增量、推理过程（reasoning / thinking）、工具调用（内置生图会执行）、Token 用量、随时停止。
- **会话管理**：新建、重命名、删除、按会话保存模型、重启后恢复。
- **多模态**：
  - 图片：服务端归一化为最长边 2048px，并生成 320px 缩略图；不具备视觉能力的模型可配置「图片识别工具」，先由视觉模型转写为文字（含逐字 OCR）。
  - 文档：PDF / DOCX / TXT / Markdown / CSV 文本提取。
  - 视频：Gemini ≤18 MiB 走原生视频；其他模型通过 ffmpeg 1fps 抽帧（最多 60 帧）。
  - 能力不足时 **界面禁用 + 服务端明确报错**，不会静默降级。
- **聊天内生成图片**：在设置里单独指定「图像生成工具」的供应商与模型后，聊天模型可以在对话中自动调用 `generate_image` 画图并在消息内联展示；聊天模型本身无需支持生图。
- **图片识别回退**：设置「图片识别工具」后，被显式标记为 `text-only` 的聊天模型也能接收图片——侧车先用视觉模型把图片转写为文字（含逐字 OCR），再交给聊天模型；每张图只识别一次。
- **网络代理**：跟随系统代理 / 直连 / 自定义 HTTP、HTTPS、SOCKS5。
- **本机安全**：渲染进程无法访问网络；所有供应商请求经主进程 → 本地 sidecar；API Key 只在加密存储中出现。
- **AI 设计与编码工作台**：左侧任务对话 + 右侧工作区的双栏结构，分层画布与代码编辑器在同一区域用 tab 切换。画布支持图层树、蒙版、混合模式、非破坏性调色、选区与撤销；AI 通过 `canvas_*` 工具直接修改画布。代码面板支持目录树、CodeMirror 编辑、Diff 审查、终端、预览，并可把画布转换为代码后与设计做视觉比对。

## 架构

```text
┌──────────────────────────── Electron ────────────────────────────┐
│  Renderer (React + Zustand)                                      │
│      │ contextBridge（仅用途化方法，无通用 invoke）               │
│      ▼                                                           │
│  Main process                                                    │
│   ├─ IPC 校验（Zod）+ sender 白名单                               │
│   ├─ node:sqlite：会话 / 消息 / 设置 / 附件元数据                │
│   ├─ secure-store：safeStorage 加密主密钥                        │
│   └─ SidecarManager：127.0.0.1 随机端口 + 一次性 Bearer Token     │
│           │ HTTP（仅主进程）                                      │
│           ▼                                                       │
│  FastAPI sidecar（Python，项目内 .venv）                          │
│   ├─ /health（免认证）                                            │
│   ├─ /v1/providers、/v1/keys：供应商与加密 Key                   │
│   ├─ /v1/uploads：附件落盘与多模态预处理                          │
│   └─ /v1/chat/completions：统一 SSE 事件                          │
└───────────────┬───────────────────────────────────────────────────┘
                │ httpx（显式代理，trust_env=False）
                ▼
        OpenAI / Anthropic / Gemini / OpenAI 兼容供应商
```

四层边界是强制的：渲染进程不直连 `localhost`，也不直连任何外部域名；CSP 为 `connect-src 'self'`。

## 安全模型

| 项 | 实现 |
|---|---|
| 渲染进程 | `sandbox: true`、`contextIsolation: true`、`nodeIntegration: false`、禁用 `webview`、拒绝新窗口与非白名单跳转 |
| IPC | 每个 channel 都有 Zod schema；主进程校验 sender 必须是本应用窗口 |
| Sidecar 认证 | 每次启动生成 32 字节随机 Token，经环境变量注入；除 `/health` 外全部校验 Bearer |
| 监听范围 | 仅 `127.0.0.1`，开发模式固定 8000，打包后随机空闲端口 |
| API Key | 主进程用 Electron `safeStorage` 保存 32 字节主密钥；sidecar 用 SHA-256 派生 Fernet key 加密 Key；列表接口只返回状态，不返回密钥 |
| 日志 | 统一脱敏（`sk-`、Bearer、Authorization），不记录请求体与密钥 |
| 代理头 | `X-WeiAgent-Proxy` 只接受 http/https/socks5，长度、空白、路径、查询串均校验 |
| 工具调用 | 内置 `generate_image` 由侧车执行；工作台的 `canvas_*` 工具由主进程执行、只修改画布文档。**AI 不会直接写代码文件**（必须先看 Diff 并由用户点击应用）。其它模型返回的工具仍只透传展示 |
| 工作台文件与终端 | 只能访问用户显式选择的目录；所有路径经 `realpath + relative` 校验，拒绝越界符号链接。终端每次执行前由主进程弹出原生确认框，命令本身不在沙箱内 |

主密钥文件位于应用数据目录；删除或更换主密钥后，已保存的 API Key 将无法解密，需要重新录入。

## 环境要求

- macOS 13+（Intel / Apple Silicon）或 Windows 10/11 x64
- Node.js **24+**、npm 11+
- Python **3.12**
- ffmpeg（推荐；缺失时视频抽帧不可用，Gemini 原生视频仍可用）

## 本地开发

### 1. 安装前端依赖

仓库已在 `.npmrc` 中把 npm cache 指向项目内目录，避免 `~/.npm` 权限问题：

```bash
npm install
```

### 2. 创建 Python 虚拟环境

macOS / Linux：

```bash
python3 -m venv server/.venv
SSL_CERT_FILE=/etc/ssl/cert.pem server/.venv/bin/pip install -r server/requirements.txt
SSL_CERT_FILE=/etc/ssl/cert.pem server/.venv/bin/pip install pytest pytest-asyncio pyinstaller
```

> `SSL_CERT_FILE` 适用于 python.org 安装包缺少 CA 证书的情况。若你的环境已有证书，可去掉该变量。
> 网络较慢时可以使用镜像，例如 `-i https://mirrors.aliyun.com/pypi/simple/`。

Windows：

```powershell
py -3.12 -m venv server\.venv
server\.venv\Scripts\python.exe -m pip install -r server\requirements.txt
server\.venv\Scripts\python.exe -m pip install pytest pytest-asyncio pyinstaller
```

### 3. 安装 ffmpeg（可选）

```bash
npm run fetch:ffmpeg               # macOS：下载静态 ffmpeg/ffprobe 到 resources/bin/ffmpeg
npm run fetch:ffmpeg:win           # Windows：下载到 resources\bin\ffmpeg
resources/bin/ffmpeg/ffmpeg -version
```

也可以使用系统安装的版本（macOS `brew install ffmpeg`；Windows `winget install Gyan.FFmpeg`）。
开发模式优先使用项目内 `resources/bin/ffmpeg`，打包时只会带上这里的静态二进制（Homebrew 动态链接版本无法分发）。
静态包从 npmmirror 的 ffmpeg-static 镜像下载，可用 `WEIAGENT_FFMPEG_MIRROR` 覆盖。

### 4. 启动

```bash
npm run dev
```

主进程会自动拉起 `server/.venv` 中的 sidecar，并在启动后轮询 `/health`。界面左下角的 LED 表示本地服务状态。

单独调试 sidecar：

```bash
npm run dev:server       # http://127.0.0.1:8000，开发模式不校验 Token
curl http://127.0.0.1:8000/health
```

> 独立运行时会复用 `server/data/dev-master-key`。删除该文件会导致已保存的 Key 失效。

## 配置供应商

1. 打开侧栏「供应商」，选择供应商。
2. 填写 Base URL：所有供应商都可编辑，留空即恢复该供应商的默认地址。可以直接粘贴完整端点，保存时会自动去掉 `/chat/completions`、`/messages`、`/models` 等后缀。自定义供应商没有默认地址，必须填写。
3. 填写 API Key：可留空以保留已保存的 Key；无需鉴权的本地/内网端点也可以完全留空（例如 Ollama）。
4. 填写模型 ID：可以手写任意模型，不要求出现在供应商的 `/models` 列表中。
5. 点击「保存并验证」：先调用 `/models`；若端点不提供该接口，或手写模型不在列表中，会发送一条最小对话探测该模型。验证成功后 Key 加密入库，模型列表（如有）写入缓存。
6. 在对话顶栏选择供应商与模型；也可以直接输入模型 ID。

> 修改 Base URL 后，已保存的 API Key 会随请求发送到该地址，请只填写可信端点。若要改用无鉴权端点而此前保存过 Key，请先「删除配置」。

没有 Key 的供应商同样会创建一条配置记录，因此可以正常新建会话并发送消息；请求中不会携带 `Authorization`、`x-api-key` 或 `x-goog-api-key`。

代理设置位于「设置 → 网络代理」：

- **跟随系统**：主进程读取 `session.resolveProxy()`，按供应商域名解析后透传给 sidecar。
- **直连**：不传代理。
- **自定义**：例如 `http://127.0.0.1:7890` 或 `socks5://127.0.0.1:1080`。

## 测试

```bash
npm run test          # Vitest：IPC 契约、SSE 分帧、代理解析、格式化
npm run test:server   # Pytest：适配器、SSE、认证、Fernet、上传限额
npm run typecheck     # TypeScript strict
```

端到端（Playwright）骨架位于 `tests/e2e`，需要真实应用与 provider mock。

### 真实 Key 手工验收清单

1. 四家 Key 分别「保存并验证」，错误 Key 有可读提示；重启后仍显示已配置。
2. 每家完成一次流式对话；中途「停止」立即中断。
3. DeepSeek reasoner / Claude thinking 的推理内容以独立样式展示。
4. OpenAI / Anthropic / Gemini 各上传一张图片并得到描述。
5. 上传 PDF 与 DOCX，模型能引用其中内容。
6. Gemini 上传短视频走原生路径；切换 OpenAI 模型后视频附件禁用并提示原因。
7. 关闭并重启应用，会话、消息、窗口尺寸均恢复。
8. 强制结束 sidecar 进程，界面显示异常并在退避后恢复。
9. 搜索 `userData/logs/sidecar.log`，确认没有 API Key / Authorization 明文。
10. 切换三种代理模式，确认 OpenAI / Gemini 连接结果符合网络环境。

## 打包

打包必须在对应当前平台上完成（PyInstaller 不支持交叉编译）：

### macOS（当前机器可产出 x64 未签名包）

```bash
npm run fetch:ffmpeg     # 可选：下载静态 ffmpeg/ffprobe
npm run icon             # 可选：从 build/icon.svg 重新生成图标
npm run dist:mac
```

产物在 `release/`：`WeiAgent-0.1.0-x64.dmg` 与 `.zip`。

`.npmrc` 已把 Electron 二进制源指向 npmmirror（GitHub 直连较慢时仍建议保留）；
如需换源，删除该行或设置 `ELECTRON_MIRROR` 环境变量。

首次打开未签名应用会被 Gatekeeper 拦截，可右键「打开」，或：

```bash
xattr -dr com.apple.quarantine /Applications/WeiAgent.app
```

### Windows

在 Windows 机器或 CI 上：

```powershell
npm install
py -3.12 -m venv server\.venv
server\.venv\Scripts\python.exe -m pip install -r server\requirements.txt pyinstaller
powershell -ExecutionPolicy Bypass -File scripts\fetch-ffmpeg.ps1
npm run dist:win
```

产物为 NSIS 安装包与 portable exe。macOS 无法构建可用的 Windows sidecar；请使用 Windows 或 CI 矩阵。

### 打包做了什么

- `scripts/build-sidecar.*` 用 PyInstaller 生成 `build/sidecar/weiagent-server/`，并做一次 `/health` 冒烟测试。
- `electron-builder.yml` 将 sidecar 与 `resources/bin/ffmpeg` 注入 `Resources/`。
- `build/afterPack.cjs` 校验 sidecar 存在并设置可执行权限；sidecar 缺失时构建失败。

## 数据位置

| 数据 | 位置 |
|---|---|
| 会话 / 消息 / 设置 / 附件索引 | Electron `userData` 下的 SQLite（`weiagent.db`） |
| 窗口状态 | `userData/window-state.json` |
| 主密钥 | `userData` 下由 `safeStorage` 加密的文件 |
| sidecar 数据库 | `userData/data/sidecar.db` |
| 上传与预处理文件 | `userData/data/uploads/<id>/` |
| sidecar 日志 | `userData/logs/sidecar.log`（5 MB 轮转） |

macOS 默认在 `~/Library/Application Support/WeiAgent`；Windows 在 `%APPDATA%\WeiAgent`。开发模式下应用名可能为 `weiagent`。

## 常见问题

**界面提示本地服务启动失败**

查看 `userData/logs/sidecar.log`。常见原因：`server/.venv` 不存在、依赖未安装、端口被占用。开发模式默认尝试 8000，失败后改用随机端口。

**OpenAI / Gemini 连接超时，Anthropic 返回 403**

通常是网络环境需要代理。把「设置 → 网络代理」改为自定义并填入本机代理地址，或在开启系统代理后选择「跟随系统」。sidecar 不读取 `HTTP_PROXY` 环境变量，代理只通过主进程显式传递。

**视频附件提示无法读取**

安装 ffmpeg 或用 `npm run fetch:ffmpeg` 打包。Gemini 模型在视频 ≤18 MiB 时可直接读取，无需 ffmpeg。

**更换机器后 Key 无法解密**

主密钥随 `safeStorage` 绑定当前用户/机器。请在供应商页「删除配置」后重新录入。

**开发模式出现 CSP 报警**

开发模式的 CSP 由渲染页面的 meta 标签提供，并额外放行 Vite HMR WebSocket；生产模式由主进程注入更严格的响应头。

## 工作台（设计与编码）

打开侧边栏「工作台」，新建一个工作区即可开始：

- **工作区布局**：宽窗为「对话 + 工作区」；分层画布与代码编辑器共用右侧工作区，通过顶部 tab 切换，并记住上次停留的标签。窄窗自动切换为单栏标签。
- **分层画布**：图层树、显示/锁定、层级、混合模式、非破坏性调色（亮度/对比/饱和/色相/色温/曝光/模糊）、线性/径向/多边形蒙版、矩形选区、拖动与缩放、撤销/重做。画布文档以 JSON 保存，图片只保存资产引用。
- **AI 任务**：在左侧描述需求，例如「做一个深色科技风的发布会海报」。AI 通过 `canvas_generate_layout`、`canvas_add_layer`、`canvas_update_layer`、`canvas_adjust_layer`、`canvas_apply_mask`、`canvas_set_selection`、`canvas_inpaint_selection` 等工具直接改画布；每轮工具修改都可以用「撤销 AI 修改」回退。工具协议目前只支持 OpenAI / OpenAI 兼容聊天模型。
- **局部重绘**：先在画布上框选区域，再让 AI「把这里换成蓝色渐变」。主进程会渲染选区底图与 alpha 蒙版，调用 OpenAI `/images/edits`（需要在设置中配置「图像生成工具」）。
- **代码面板**：选择项目目录后浏览/编辑文件；「从画布生成」会先展示 Diff，用户点击应用后才写盘；终端在主进程原生确认后执行（无 PTY，交互式程序不适用）；「预览」渲染当前 HTML，「对比设计」把预览截图与画布缩略图交给视觉模型（需要在设置中配置「图片识别工具」）。

**已知边界**：代码预览面向自包含 HTML；相对路径资源、需要构建的框架页面不在本期支持。视觉比对衡量的是「设计目标 vs 代码实现」，不声称像素级一致。

## 范围与限制

- 不实现远程模式（JWT、PostgreSQL、Vault、OTel、Langfuse）。
- 不实现自动更新、代码签名与公证。
- 仅执行内置的 `generate_image` 工具（见「图像生成工具」设置）；其它 `tool-call` 只展示，不执行。
- 工具调用协议目前只覆盖 OpenAI / OpenAI 兼容聊天适配器；Anthropic 与 Gemini 的工具调用仍在规划中。
- 图片识别回退只对显式标记为 `text-only` 的聊天模型生效（能力未知或仅缺少 `vision` 标签时仍原样发图）；识别结果按附件缓存在进程内，重启后首次发送会重新识别，识别 token 计入视觉模型用量。
- 不维护硬编码模型白名单：模型列表以供应商 `/models` 为准，也可以手写任意模型 ID；能力仍按模型 ID 规则推断。
- 所有供应商均可修改 Base URL，但协议固定为各自适配器（OpenAI / Anthropic / Gemini / OpenAI 兼容）。不支持 Azure 的 deployment 路径与 `api-version` 查询参数、OpenAI Responses API，也不支持在界面中动态新增供应商条目。
- 仅在 macOS 上产出未经签名的 x64 包；arm64 与 Windows 包需在对应平台构建。

## 目录

```text
src/main/        Electron 主进程：sidecar 生命周期、IPC、SQLite、附件、安全存储
src/preload/     contextBridge 唯一出口
src/renderer/    React 界面与 Zustand 状态
src/shared/      IPC 契约、领域类型、SSE / 代理工具
server/          FastAPI sidecar、供应商适配器、多模态预处理
scripts/         开发、打包、图标、ffmpeg 获取
build/           electron-builder 钩子、图标源文件、sidecar 产物
tests/           Vitest 与 Playwright
```
