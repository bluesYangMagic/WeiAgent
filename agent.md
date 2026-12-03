# 跨平台 AI 智能体桌面应用 — 完整开发文档

> 文档版本：v2.0（含 FastAPI 服务端）  
> 目标平台：macOS（Apple Silicon / Intel）+ Windows 10/11  
> 技术基线（2026-06）：Electron 42+ · React 19.3.1 · TypeScript 5.x · Tailwind CSS v4 · Zustand 5 · electron-vite · Python 3.12+ · FastAPI 0.115+ · Pydantic v2 · Uvicorn  
> 文档定位：可直接作为仓库 `/docs/ARCHITECTURE.md` 与 `/docs/DEVELOPMENT.md` 的合并基线


## 1. 项目概述

**产品形态**：对话式 AI 智能体桌面客户端。用户可配置多家 AI 供应商的 API Key，在对话中上传图片、文档、视频等多模态内容，由模型理解与推理。供应商对接与密钥持有由独立的 FastAPI 服务端承担，桌面端负责界面、编排与系统集成。

**设计目标**：

- **安全优先**：渲染进程永不持有 Node 权限；供应商 API Key 不落桌面端明文，服务端加密存储、单次请求作用域内解密；IPC 面收窄至最小必要。
- **供应商无关**：统一适配器层接入 OpenAI、Anthropic、Google Gemini、DeepSeek、Qwen、Zhipu、Moonshot、OpenRouter、Ollama 等，新增供应商不触碰对话逻辑。
- **多模态原生**：图片、文档、视频均有一等公民处理管道；视频按供应商能力路由——Gemini 原生视频路径与帧采样路径自动选择，能力不足时明确报错而非静默降级。
- **工程级可维护**：四层进程边界清晰，类型在 main / preload / renderer / shared 之间共享，状态按领域切片，业务逻辑不散落在组件中。
- **视觉辨识度**：赛博科技风但不牺牲可读性——深色底、克制霓虹、玻璃层次、语义化色彩。


## 2. 架构总览

### 2.1 四层职责划分

| 层 | 进程 | 职责 | 信任级别 |
|---|---|---|---|
| **渲染进程** | Chromium Renderer | 界面、交互、Zustand 状态 | 不可信 |
| **Electron 主进程** | Node.js | 窗口管理、系统托盘、文件选择、sidecar 生命周期编排、渲染进程 ↔ 服务端的安全代理 | 可信，但**不持有供应商密钥** |
| **FastAPI 服务端** | Python Sidecar 或远程 | 供应商适配器、服务端密钥管理、多模态预处理、流式转发、用量计量 | 可信核心 |
| **AI 供应商** | 远程 API | 模型推理 | 外部 |

**独立服务端的理由**：Agent 任务常为包含规划、工具调用、多轮生成的长流程，持续数十秒，放在独立进程中比塞进渲染进程或主进程更稳定；Python 的文档解析、视频抽帧、向量检索生态成熟度显著高于 Node；密钥集中到服务端后，桌面端泄露不直接等于供应商密钥泄露，攻击面收窄。

### 2.2 两种部署拓扑

**拓扑 A：本地 Sidecar（默认，面向终端用户）**

FastAPI 以 PyInstaller `onedir` 形式随 Electron 打包，主进程在应用启动时拉起，监听 `127.0.0.1` 随机端口，通过一次性随机 Bearer Token 认证。开发环境固定 `8000`。

```text
Renderer ──IPC──> Electron Main ──HTTP/SSE──> 127.0.0.1:<random> ──> 供应商 API
                     │
                     └── 启动 / 健康检查 / 优雅终止 FastAPI sidecar
```

**拓扑 B：远程服务端（团队/企业，或跨设备同步会话）**

FastAPI 部署于云端（Docker + PostgreSQL + Redis），桌面端经 HTTPS 连接，使用用户登录态（JWT）认证。服务端密钥来自 Vault 或云 KMS。两种拓扑共享同一套适配器代码与 API 契约，仅配置与认证方式不同。


## 3. 技术栈与版本锁定

| 层 | 技术 | 版本线 | 说明 |
|---|---|---|---|
| 桌面框架 | Electron | 42+（Chromium M148 / Node 24） | 仅最新 3 个主版本获安全补丁，必须锁在支持窗口内 |
| UI 框架 | React | 19.x | 并发特性与 Actions 可用 |
| 语言（前端） | TypeScript | 5.x，`strict: true` | 全进程共享类型 |
| 构建 | electron-vite + electron-builder | 最新稳定 | main / preload / renderer 三进程统一 Vite 配置 |
| 样式 | Tailwind CSS | v4 | CSS-first 配置，`@theme` 定义设计令牌 |
| 状态 | Zustand | 5.x | slices 模式 + persist + devtools |
| IPC 桥 | contextBridge + 类型化契约 | — | 不使用 `remote`，不暴露原始 `ipcRenderer` |
| 桌面密钥 | Electron `safeStorage`（优先）/ `keytar`（回退） | — | 仅用于桌面端自身凭证，不存供应商 Key |
| 服务端语言 | Python | 3.12+ | — |
| 服务端框架 | FastAPI | 0.115+ | `StreamingResponse` + async 生成器稳定可用 |
| 服务端校验 | Pydantic | v2 | 请求/响应模型与流式事件定义 |
| 服务端 DB | SQLAlchemy 2.x + Alembic | 最新稳定 | 本地 SQLite / 远程 PostgreSQL |
| 服务端密钥加密 | `cryptography`（Fernet / AES-GCM） | 最新稳定 | 主密钥来自 OS 密钥链或 Vault/KMS |
| 服务端可观测性 | OpenTelemetry + Langfuse（生产启用） | 最新稳定 | trace 贯穿主进程 → FastAPI → 供应商 |

**版本纪律**：`package.json` 中 Electron 使用精确版本锁定，CI 增加 `electron-version-guard` 步骤，避免滑入 EOL 主版本。Python 依赖用 `uv` 锁定，CI 校验 `uv.lock` 与 `pyproject.toml` 一致。


## 4. 工程级项目结构

```text
ai-agent-desktop/
├── electron.vite.config.ts
├── electron-builder.yml
├── package.json
├── pyproject.toml                 # Python 项目（uv）
├── tsconfig.json                  # solution-style，引用下面三个
├── tsconfig.main.json
├── tsconfig.preload.json
├── tsconfig.renderer.json
│
├── src/                           # Electron + React
│   ├── main/                      # 主进程：唯一持有 OS 权限的进程
│   │   ├── index.ts               # app 生命周期 + window 创建
│   │   ├── windows/
│   │   │   ├── main-window.ts     # BrowserWindow 配置（安全基线在此断言）
│   │   │   └── window-state.ts
│   │   ├── ipc/
│   │   │   ├── register-all.ts    # 集中注册，白名单式
│   │   │   ├── chat.handlers.ts
│   │   │   ├── provider.handlers.ts
│   │   │   ├── file.handlers.ts
│   │   │   └── secrets.handlers.ts
│   │   ├── services/
│   │   │   ├── sidecar-manager.ts # 启动/健康检查/崩溃重启/优雅终止 FastAPI
│   │   │   ├── api-proxy.ts       # 渲染进程 ↔ 服务端的唯一代理，附加认证头
│   │   │   ├── chat.service.ts
│   │   │   ├── attachment.service.ts
│   │   │   └── secrets.service.ts # 仅管理桌面端自身凭证
│   │   ├── repositories/          # 本地会话/消息/UI 偏好
│   │   │   ├── conversation.repo.ts
│   │   │   ├── message.repo.ts
│   │   │   └── settings.repo.ts
│   │   └── storage/
│   │       ├── database.ts        # 本地 SQLite（会话缓存、UI 偏好）
│   │       └── keychain.ts        # safeStorage，仅存桌面端凭证
│   │
│   ├── preload/
│   │   ├── index.ts               # contextBridge 唯一出口
│   │   └── index.d.ts             # 渲染进程可见的环境类型
│   │
│   ├── shared/                    # 三进程共享，零运行时依赖
│   │   ├── ipc/
│   │   │   ├── channels.ts
│   │   │   └── contracts.ts       # 请求/响应类型 + Zod schema
│   │   ├── domain/
│   │   │   ├── conversation.ts
│   │   │   ├── message.ts
│   │   │   ├── attachment.ts
│   │   │   └── provider.ts
│   │   └── constants/
│   │       └── limits.ts
│   │
│   └── renderer/                  # React 应用（不可信上下文）
│       ├── index.html
│       └── src/
│           ├── main.tsx
│           ├── App.tsx
│           ├── app/
│           │   ├── router.tsx
│           │   └── providers.tsx
│           ├── features/          # 按功能域组织
│           │   ├── chat/
│           │   │   ├── components/
│           │   │   │   ├── ChatView.tsx
│           │   │   │   ├── MessageList.tsx
│           │   │   │   ├── MessageBubble.tsx
│           │   │   │   ├── Composer.tsx
│           │   │   │   └── AttachmentTray.tsx
│           │   │   ├── hooks/
│           │   │   └── store/chat.store.ts
│           │   ├── providers/
│           │   │   ├── components/
│           │   │   │   ├── ProviderSettings.tsx
│           │   │   │   └── ApiKeyForm.tsx
│           │   │   └── store/provider.store.ts
│           │   ├── attachments/
│           │   └── settings/
│           ├── components/ui/     # 无业务语义的通用组件
│           │   ├── GlassPanel.tsx
│           │   ├── NeonButton.tsx
│           │   ├── CyberSelect.tsx
│           │   └── StatusLed.tsx
│           ├── styles/
│           │   ├── globals.css
│           │   └── cyber-tokens.css
│           └── lib/
│               ├── ipc-client.ts
│               └── format.ts
│
├── server/                        # ★ FastAPI 服务端
│   ├── pyproject.toml
│   ├── uvicorn.conf.py
│   ├── main.py                    # app 工厂 + 生命周期
│   │
│   ├── app/
│   │   ├── api/
│   │   │   ├── deps.py            # 依赖注入：认证、DB session、适配器工厂
│   │   │   ├── routes/
│   │   │   │   ├── chat.py        # POST /v1/chat/completions（SSE）
│   │   │   │   ├── providers.py   # 供应商 CRUD + 连接测试
│   │   │   │   ├── keys.py        # 服务端密钥写入/轮换/删除
│   │   │   │   ├── models.py      # 模型列表与能力查询
│   │   │   │   ├── uploads.py     # 多模态上传与预处理
│   │   │   │   └── health.py
│   │   │   └── middleware/
│   │   │       ├── auth.py        # Bearer Token / JWT
│   │   │       ├── request_id.py
│   │   │       └── error_handler.py
│   │   ├── core/
│   │   │   ├── config.py          # Pydantic Settings
│   │   │   ├── security.py        # Fernet / AES-GCM 加解密
│   │   │   ├── logging.py         # 结构化日志 + 密钥脱敏
│   │   │   └── limits.py          # 速率与大小限制
│   │   ├── providers/             # ★ 供应商适配器
│   │   │   ├── base.py            # BaseLLMProvider 抽象
│   │   │   ├── factory.py         # LLMFactory
│   │   │   ├── registry.py        # 供应商元数据、能力标志、默认 base_url
│   │   │   ├── openai_adapter.py
│   │   │   ├── anthropic_adapter.py
│   │   │   ├── gemini_adapter.py
│   │   │   └── openai_compatible_adapter.py
│   │   ├── multimodal/
│   │   │   ├── pipeline.py
│   │   │   ├── image.py
│   │   │   ├── document.py
│   │   │   └── video.py           # ffmpeg 抽帧（线程池）
│   │   ├── services/
│   │   │   ├── chat_service.py    # 编排：取密钥 → 适配器调用 → SSE 转发
│   │   │   ├── key_service.py     # 服务端密钥生命周期
│   │   │   └── usage_service.py   # token / 成本计量
│   │   ├── schemas/
│   │   │   ├── chat.py
│   │   │   ├── provider.py
│   │   │   └── stream.py          # UnifiedStreamEvent 的 Python 定义
│   │   └── db/
│   │       ├── models.py          # SQLAlchemy 2.x
│   │       ├── session.py
│   │       └── migrations/        # Alembic
│   └── tests/
│       ├── test_adapters.py
│       ├── test_sse.py
│       └── test_key_security.py
│
├── resources/                     # 图标等构建期静态资源
└── build/                         # entitlements / installer / sidecar 产物
```

**分层规则**：

1. `shared/` 不得导入 `main/`、`preload/`、`renderer/` 中的任何模块。
2. `renderer/` 不得直接导入 Node 内置模块；所有系统能力经 `preload` 暴露。
3. `main/services/` 可调用 `repositories/`，但不得直接操作 `BrowserWindow`，也不得直接调用任何 AI 供应商 SDK。
4. `renderer/features/*/store/` 只管理本域状态，跨域协作通过组合 action 或主进程完成。
5. `server/app/services/` 和 `server/app/api/` **禁止直接 `import openai` / `import anthropic`**，必须经 `BaseLLMProvider`；由 CI lint 规则强制。


## 5. Electron 安全架构（不可妥协项）

### 5.1 进程信任模型

main 可信、renderer 不可信、preload 是唯一受 sanction 的桥。安全设计目标：让“渲染进程被攻破”不等于“系统被攻破”。

### 5.2 BrowserWindow 安全基线

每个 `BrowserWindow` 必须显式断言以下配置，不能依赖默认值：

```ts
webPreferences: {
  preload: path.join(__dirname, 'preload.js'),
  nodeIntegration: false,
  contextIsolation: true,
  sandbox: true,
  webSecurity: true,
  allowRunningInsecureContent: false,
  spellcheck: false,
}
```

### 5.3 preload 收窄原则

`contextBridge.exposeInMainWorld` 暴露的 API 必须按用途收窄、按版本命名、带 Schema 校验。禁止把原始 `ipcRenderer` 或任意 channel 分发器交给渲染进程。

```ts
// preload/index.ts
contextBridge.exposeInMainWorld('api', {
  chat: {
    send: (payload: ChatSendRequest) => ipcRenderer.invoke(CHANNELS.CHAT_SEND, payload),
    onStreamChunk: (cb: (chunk: StreamChunk) => void) => { /* 订阅并返回 unsubscribe */ },
  },
  provider: {
    list: () => ipcRenderer.invoke(CHANNELS.PROVIDER_LIST),
    testConnection: (id: string) => ipcRenderer.invoke(CHANNELS.PROVIDER_TEST, id),
  },
  files: {
    pick: (options: PickOptions) => ipcRenderer.invoke(CHANNELS.FILE_PICK, options),
  },
  secrets: {
    setApiKey: (providerId: string, key: string) => ipcRenderer.invoke(CHANNELS.SECRET_SET, providerId, key),
    hasApiKey: (providerId: string) => ipcRenderer.invoke(CHANNELS.SECRET_HAS, providerId),
  },
});
```

### 5.4 IPC 契约与 sender 校验

共享 `contracts.ts` 中用 Zod 定义每个 channel 的请求/响应 Schema，main 侧 `ipcMain.handle` 入口统一 parse，失败即拒绝。同时校验 `event.senderFrame.url` 与 allowlist。

### 5.5 CSP

生产环境通过 `session.defaultSession.webRequest.onHeadersReceived` 注入严格 CSP：

```text
default-src 'self';
script-src 'self';
style-src 'self' 'unsafe-inline';
img-src 'self' data: blob:;
media-src 'self' blob:;
connect-src 'self';
```

渲染进程不直接访问任何外部域名——所有 AI 请求经主进程代理到本地 sidecar 或远程服务端，因此 `connect-src` 可收窄至 `'self'`（远程模式下追加服务端域名）。

### 5.6 视频帧传输的特殊禁令

Electron 存在 contextBridge 与 `VideoFrame` 组合的隔离绕过漏洞（CVE-2026-34780，CVSS 8.3）。绝对不要将 `VideoFrame` 对象直接跨 `contextBridge` 传递。本项目视频处理在服务端完成，渲染进程只接收采样后的缩略图或 `ArrayBuffer`，天然规避该风险类别。


## 6. FastAPI 服务端设计

### 6.1 适配器层：抽象基类 + 工厂

所有供应商访问必须经过 `BaseLLMProvider`，由 `LLMFactory.get_provider(provider_id)` 实例化。依赖倒置原则——供应商 SDK 升级或替换不影响核心业务逻辑。

```python
# server/app/providers/base.py
from abc import ABC, abstractmethod
from typing import AsyncIterator

class BaseLLMProvider(ABC):
    @abstractmethod
    async def chat(self, request: UnifiedChatRequest, api_key: str) -> AsyncIterator[UnifiedStreamEvent]: ...

    @abstractmethod
    async def list_models(self) -> list[ModelInfo]: ...

    @abstractmethod
    def supports(self, capability: Capability) -> bool: ...
```

### 6.2 统一流式事件

```python
# server/app/schemas/stream.py
from typing import Literal, Union
from pydantic import BaseModel

class TextDelta(BaseModel):
    type: Literal["text-delta"] = "text-delta"
    text: str

class ReasoningDelta(BaseModel):
    type: Literal["reasoning-delta"] = "reasoning-delta"
    text: str

class ToolCallEvent(BaseModel):
    type: Literal["tool-call"] = "tool-call"
    call: ToolCall

class GenerationProgressEvent(BaseModel):
    type: Literal["generation-progress"] = "generation-progress"
    call_id: str | None = None
    status: Literal["queued", "running"] = "running"
    progress: int = 0
    message: str | None = None

class GenerationResultEvent(BaseModel):
    type: Literal["generation-result"] = "generation-result"
    call_id: str | None = None
    attachment: UploadMeta | None = None
    error: GenerationError | None = None

class UsageEvent(BaseModel):
    type: Literal["usage"] = "usage"
    input_tokens: int
    output_tokens: int

class ErrorEvent(BaseModel):
    type: Literal["error"] = "error"
    code: str
    message: str

class DoneEvent(BaseModel):
    type: Literal["done"] = "done"

UnifiedStreamEvent = Union[
    TextDelta,
    ReasoningDelta,
    ToolCallEvent,
    GenerationProgressEvent,
    GenerationResultEvent,
    UsageEvent,
    ErrorEvent,
    DoneEvent,
]
```

渲染进程只消费这一套事件，不需要知道底层是 OpenAI SSE、Anthropic event stream 还是 Gemini chunk。TS 侧在 `shared/domain/` 中定义形状一致的 discriminated union，由契约测试保证两侧一致。

**工具执行边界**：侧车只执行内置的 `generate_image`（由用户单独配置的图像模型承担，见 `services/image_tool.py`）。聊天适配器只需实现 OpenAI function 协议；其它工具调用仍然只透传展示，不执行本地命令或文件写入。

**图片识别不是工具调用**：当聊天模型被显式标记为 `text-only` 且配置了「图片识别工具」时，`ChatService` 会在发送前调用视觉模型把图片转写为文字（`services/vision_tool.py`），并从消息中移除图片引用；这适用于所有聊天适配器，且结果按附件缓存在进程内。能力未知或仅缺少 `vision` 标签时不触发，保持原样发图的既有语义。

**客户端工具交接**：工作台的画布工具由主进程执行。`ChatRequest.clientTools` 携带 OpenAI function 定义；侧车只负责声明给模型，收到调用后不再执行、不写 `tool` 消息，而是产出 `ToolHandoffEvent`（有序 calls、本轮已执行的内置工具结果、助手正文）并结束本次 SSE。主进程按 calls 顺序执行画布工具、把 assistant `tool_calls` 与 `tool` 结果补进历史，再发起下一次请求（最多 4 轮）。侧车保留名 `generate_image` 禁止由客户端声明；该协议只对 OpenAI/OpenAI 兼容适配器生效。

### 6.3 供应商覆盖策略

“市面上所有常用供应商”不需要无限分支：

| 供应商 | 适配器 | 理由 |
|---|---|---|
| OpenAI | `openai_adapter.py` | 原生 Responses API / Chat Completions，reasoning 字段 |
| Anthropic | `anthropic_adapter.py` | system prompt 独立参数、tool use 格式、event stream 结构不同 |
| Google Gemini | `gemini_adapter.py` | 原生视频 inline、`generateContent` 协议 |
| DeepSeek / Qwen / Moonshot / Zhipu / OpenRouter / Ollama / vLLM | `openai_compatible_adapter.py` | OpenAI SDK 格式兼容，仅 base_url 与模型名不同 |

新增供应商只需实现适配器 + 在 `registry.py` 注册，不触碰对话路由和流式转发逻辑。

### 6.4 流式输出：SSE + StreamingResponse

```python
# server/app/api/routes/chat.py
@router.post("/v1/chat/completions")
async def chat_completions(
    body: ChatRequest,
    provider: BaseLLMProvider = Depends(get_provider),
    api_key: str = Depends(get_decrypted_api_key),
):
    async def event_stream():
        try:
            async for event in provider.chat(body, api_key):
                yield f"data: {event.model_dump_json()}\n\n"
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            yield f"data: {ErrorEvent(code='stream_failed', message=str(exc)).model_dump_json()}\n\n"

    return StreamingResponse(event_stream(), media_type="text/event-stream")
```

**关键实践**：

- 设置 `X-Accel-Buffering: no` 防止反向代理缓冲（远程部署必要）。
- 客户端断开时传播 `CancelledError`，确保上游供应商连接被关闭，不产生幽灵计费。
- 流式过程中的任何异常都转换为 `ErrorEvent` 发送，客户端据此显示“可重试”状态。

### 6.5 供应商密钥的服务端安全

**原则**：供应商 API Key 在服务端加密落库，内存中仅在单次请求生命周期内解密，不写日志、不返回客户端、不存入任何持久化明文结构。

**本地 Sidecar 模式**：SQLite 中的密钥用 `cryptography` 的 Fernet 或 AES-GCM 加密，密钥材料来自 OS 密钥链（macOS Keychain / Windows Credential Manager），通过 `keyring` 库读取；或由 Electron 主进程在启动 sidecar 时通过环境变量注入一次性主密钥。**绝对不要**将加密密钥硬编码在代码或配置文件中。

**远程模式**：加密密钥来自 Vault 或云 KMS；数据库中使用**信封加密**（DEK 加密密钥，KEK 由 Vault 托管），DEK 定期轮换。

```python
# server/app/core/security.py（接口示意）
from cryptography.fernet import Fernet

def encrypt_api_key(plain: str, master_key: bytes) -> bytes:
    return Fernet(master_key).encrypt(plain.encode())

def decrypt_api_key(cipher: bytes, master_key: bytes) -> str:
    return Fernet(master_key).decrypt(cipher).decode()
```

**密钥写入与验证**：

- `POST /v1/keys` 接收供应商 Key，立即用最小代价请求验证（如 OpenAI `GET /v1/models`、Anthropic 最小 messages 调用），验证通过后加密入库，响应只返回 `{ provider_id, status: "active" }`。
- `GET /v1/keys` 只返回 `has_key: true` 和创建时间，**永不回显密钥内容**。
- 密钥轮换：新 Key 先写入并验证成功，再原子替换旧密文；旧密文保留短暂宽限期，到期删除。

### 6.6 服务端认证

**本地 Sidecar**：Electron 主进程在启动 sidecar 时生成一次性随机 Bearer Token（32 字节 URL-safe 随机串），通过环境变量注入 Python 进程；FastAPI 的 `auth` 中间件校验 `Authorization: Bearer <token>`。Token 不落盘，sidecar 退出即失效。渲染进程永远不接触该 Token——所有请求经主进程 `api-proxy.ts` 转发并附加认证头。

**远程模式**：用户登录后获得 JWT，FastAPI 校验签名与过期时间，从 `sub` 提取用户身份用于密钥隔离和用量计量。

### 6.7 多模态处理（服务端）

图片、文档、视频预处理位于 `server/app/multimodal/`。Python 的 `Pillow`、`pypdf`、`python-docx`、`ffmpeg-python` 生态成熟，且服务端可用独立线程池处理计算密集任务，不阻塞 async 事件循环。

- **视频抽帧**：使用 ffmpeg 子进程或 PyAV，默认 1 fps 抽取关键帧，附时间戳元数据。在线程池执行，避免阻塞 async 路由。
- **原生视频路径**：Gemini 等支持视频 MIME 直接传入的供应商，`gemini_adapter` 接收视频文件，保留完整时序信息。
- **能力门控**：所选模型不具备某模态能力时，适配器抛 `CapabilityNotSupportedError(capability)`，不静默降级。UI 在 Composer 中根据当前模型能力集禁用不支持的附件类型。
- **大文件上传**：FastAPI `UploadFile` 流式读取，设置单文件与总请求大小上限（视频 500 MiB、文档 50 MiB），超限返回 413，不在内存中累积完整文件。

### 6.8 可观测性

**结构化日志**：所有日志 JSON 化，`request_id` 贯穿主进程 → FastAPI → 适配器 → 供应商请求。日志脱敏过滤器在 handler 层强制移除 `Authorization`、`api_key`、`x-api-key` 字段，并对文件路径中的用户目录做掩码。

**OpenTelemetry + Langfuse（生产启用）**：FastAPI 请求生成 `http.server` span，适配器调用生成 `llm` span，记录模型名、token 用量、首 token 延迟、总时长。本地 Sidecar 模式默认关闭，远程模式建议启用。

**用量计量**：`usage_service.py` 在每次 `usage` 事件到达时记录 `input_tokens` / `output_tokens`，按 `provider_id + model + user_id` 聚合，供成本看板和预算告警。


## 7. Electron 与 FastAPI 集成

### 7.1 Sidecar 生命周期（`sidecar-manager.ts`）

```text
app.whenReady()
  → 选择随机空闲端口（dev: 固定 8000）
  → 生成一次性 Bearer Token
  → spawn(PYTHON_BINARY, ["server/main.py", "--port", port])
  → 轮询 GET /health（超时 30s）
  → 就绪后存储 baseUrl + token 到内存
  → 创建 BrowserWindow
app.on('before-quit')
  → 发送 SIGTERM，等待 5s，必要时 SIGKILL
```

开发环境直接运行 `uv run uvicorn app.main:app --reload --port 8000`，生产环境运行 PyInstaller 冻结的可执行文件。PyInstaller `onedir` 包含 OS 与架构相关的原生库，**macOS 与 Windows 的 sidecar 必须在各自平台上分别构建**，不能交叉编译。

### 7.2 请求转发（`api-proxy.ts`）

渲染进程通过 `window.api.chat.send()` 发起对话，preload 交给主进程，主进程向 `127.0.0.1:<port>/v1/chat/completions` 发起 POST，逐段读取 SSE 响应，通过 `webContents.send` 推送给渲染进程。渲染进程**不直接访问 localhost**——即使被 XSS 攻破，攻击者也无法绕过主进程的认证头和请求审计。

### 7.3 打包

`electron-builder` 的 `extraResources` 包含 PyInstaller 输出目录；`afterPack` 钩子校验 sidecar 可执行文件存在且权限正确。macOS 安装包需对 sidecar 二进制单独签名和公证（Hardened Runtime 下嵌套的可执行文件必须被签名）。


## 8. 状态管理（Zustand 5）

### 8.1 分域切片，单一 store

使用 **slices 模式**在单个根 store 中组合领域切片，便于跨切片访问而不产生循环依赖。

```ts
// renderer/src/store/root.store.ts
interface RootState {
  chat: ChatSlice;
  provider: ProviderSlice;
  attachment: AttachmentSlice;
  ui: UiSlice;
}

export const useRootStore = create<RootState>()(
  devtools(
    persist(
      (...args) => ({
        chat: createChatSlice(...args),
        provider: createProviderSlice(...args),
        attachment: createAttachmentSlice(...args),
        ui: createUiSlice(...args),
      }),
      {
        name: 'ai-agent-ui',
        partialize: (s) => ({ ui: s.ui }),   // 只持久化 UI 偏好
      }
    )
  )
);
```

### 8.2 选择器纪律

Zustand v5 中对象选择器不加 `useShallow` 会导致无限重渲染，这是正确性问题而非性能问题：

```ts
import { useShallow } from 'zustand/react/shallow';
const { messages, streaming } = useRootStore(useShallow(s => ({
  messages: s.chat.messages,
  streaming: s.chat.streaming,
})));
```

**禁止**在组件中直接 `useRootStore()` 无选择器取整个 state。

### 8.3 流式状态策略

流式文本增量不逐 token 写入持久化 store，而是在 `ChatSlice` 中维护 `streamingBuffer`，以 `requestAnimationFrame` 或 30–50ms 节流合并后更新可见内容；`done` 事件到达时一次性提交最终消息并写入本地 SQLite（经主进程）。既保持流畅，也避免高频 IPC 与状态更新。


## 9. 赛博科技风设计系统

### 9.1 设计原则

采用 **“软霓虹 + 深色玻璃”** 路线：赛博朋克气质来自色彩与层次，而非 CRT 扫描线、闪烁或过亮饱和。颜色必须有语义角色，不用颜色做纯装饰；柔和霓虹，vibrant 但不刺眼。

### 9.2 色彩令牌（Tailwind v4 `@theme`）

```css
@theme {
  --color-void: #050508;
  --color-surface-0: #0a0a12;
  --color-surface-1: #11111c;
  --color-surface-2: #181826;

  --color-primary: #6699ff;
  --color-accent: #b266e0;
  --color-cyan: #66ddff;
  --color-success: #7aed7a;
  --color-warning: #e8993a;
  --color-danger: #ff6688;

  --color-text-primary: #e8e8f0;
  --color-text-secondary: #9a9ab0;
  --color-text-muted: #5c5c74;
}
```

语义色在深色底上必须通过 WCAG AA：primary 7.5:1、info 10.8:1、danger 6.4:1。

### 9.3 层次与玻璃态

对话界面由三个视觉层次构成：**应用底 → 侧栏/面板 → 消息气泡**。面板使用低透明度表面 + `backdrop-filter: blur(12px)` 产生玻璃感，但**消息正文区域不使用玻璃态**，以保证长时间阅读的对比度与清晰度。

```css
.glass-panel {
  background: rgba(17, 17, 28, 0.72);
  backdrop-filter: blur(14px);
  -webkit-backdrop-filter: blur(14px);
  border: 1px solid rgba(102, 153, 255, 0.12);
}
```

霓虹仅用于**焦点态、流式光标、状态 LED、选中边框**，不做大面积填充或文字发光。

### 9.4 字体与排版

界面字体使用几何无衬线（Inter / Geist Sans），代码与终端输出使用等宽（JetBrains Mono / Geist Mono）。对话正文 14px / 1.5 行高起步，可读性优先于密度。标题可选用窄体或略带 futuristic 的展示字体，但**正文和表单控件不使用装饰字体**。

### 9.5 组件清单（最小集）

| 组件 | 作用 | 赛博处理 |
|---|---|---|
| `GlassPanel` | 侧栏、设置面板容器 | 玻璃态 + 细霓虹边框（hover 时亮度微增） |
| `NeonButton` | 主操作 | 渐变底 + 柔和外发光，禁用态去除发光 |
| `MessageBubble` | 消息容器 | 用户侧 accent 左边条，助手侧无边框深色表面 |
| `StreamingCursor` | 流式输出指示 | 细竖线 + cyan 低透明度脉冲 |
| `StatusLed` | 供应商连接 / sidecar 健康状态 | 绿/黄/红小圆点，带语义化 `aria-label` |
| `Composer` | 输入区 + 附件托盘 | 底部玻璃条，附件 chip 用 surface-2 |
| `CyberSelect` | 模型/供应商选择 | 深色下拉，选中项左侧霓虹竖条 |
| `GlitchDivider` | 极少量分隔装饰 | 仅在空状态或欢迎页出现，不在对话流中 |

动效遵循 `prefers-reduced-motion`，所有霓虹脉冲与过渡在减少动态偏好下降级为静态或瞬时切换。


## 10. 开发规范

### 10.1 TypeScript

- `strict: true`，`noUncheckedIndexedAccess: true`。
- 跨进程类型只在 `shared/` 定义一次，preload 的 `index.d.ts` 引用共享类型，渲染进程通过 `window.api` 获得完整推断。
- 适配器返回的 `UnifiedStreamEvent` 使用 discriminated union，消费端必须 exhaustive check。

### 10.2 Python

- `ruff` 统一 lint 与 format；`mypy --strict` 类型检查；`uv` 管理依赖与锁文件。
- 适配器与 service 层全部 `async def`；阻塞操作（ffmpeg、文件 IO 大块读写）显式放入 `run_in_threadpool` 或 `asyncio.to_thread`。
- Pydantic v2 模型用于所有 API 边界，禁止裸 `dict` 进出路由。

### 10.3 错误处理与日志

- 主进程统一 `safeLog`：不打印 API Key、`Authorization`、完整文件路径中的用户目录部分。
- 适配器错误映射为 `{ code: ProviderErrorCode; userMessage: string }`，渲染进程只展示用户可理解的文案，技术细节写入本地滚动日志文件。
- 流式过程中的网络中断不静默吞掉：向渲染进程发送 `error` 事件，UI 在消息气泡上显示“可重试”状态。

### 10.4 测试

- **单元（前端）**：Zustand slices 的纯函数部分、`shared/contracts.ts` 的 Zod schema。
- **单元（服务端）**：适配器的 Part 翻译逻辑、能力门控、密钥加解密、日志脱敏。
- **集成**：FastAPI 路由的 Schema 校验、SSE 流式格式、认证中间件；Electron IPC handler 的 sender allowlist（mock `ipcMain`）。
- **E2E**：Playwright 的 Electron 支持，覆盖“配置 Key → 选择供应商 → 发送文本 → 上传图片 → 收到流式回复”主链路。
- **冻结产物测试**：在 CI 中对 PyInstaller 输出的 sidecar 运行 `/health` + 一次真实适配器调用，而非只测源码。
- **安全回归**：CI 断言 `webPreferences` 关键字段未被改动；`npm audit` 与 `pip audit` 监控依赖漏洞；Dependabot / Renovate 监控 Electron 安全公告。

### 10.5 构建与发布

- `electron-builder` 产出：macOS `dmg` + `zip`（Apple Silicon / Intel 双架构），Windows `NSIS` + `portable`。
- macOS 启用 Hardened Runtime 与公证（含嵌套 sidecar 二进制）；Windows 代码签名。
- `electron-updater` 自动更新，更新源与代码签名绑定。
- FastAPI sidecar 在 macOS 与 Windows 上分别构建，CI 使用矩阵构建（`macos-14` arm64、`macos-13` x64、`windows-2022` x64）。

### 10.6 本地开发启动

```bash
# 前端
npm create @quick-start/electron@latest ai-agent-desktop -- --template react-ts
cd ai-agent-desktop && npm install
npm install tailwindcss @tailwindcss/vite zustand

# 服务端
cd server && uv sync
uv run uvicorn app.main:app --reload --port 8000

# 同时启动（开发环境主进程固定连接 8000）
npm run dev
```


## 11. 实施路线

**M1 — 安全骨架 + 本地 Sidecar 闭环（3–4 周）**  
electron-vite 三进程骨架 + FastAPI 最小服务（`/health` + 单供应商 OpenAI 适配器 + SSE）+ `sidecar-manager` 拉起与认证 + preload 类型化桥 + Zustand slices + 文本流式对话。

**M2 — 多供应商与服务端密钥（2–3 周）**  
`LLMFactory` + OpenAI / Anthropic / Gemini / openai-compatible 四个适配器 + `POST /v1/keys` 加密存储与验证 + Provider 配置 UI + 能力门控与模型切换。

**M3 — 多模态管道（服务端）（2–3 周）**  
FastAPI `UploadFile` 流式上传 + 图片/文档/视频预处理 + ffmpeg 抽帧线程池 + Gemini 原生视频路径 + Composer 附件托盘与能力感知禁用。

**M4 — 赛博视觉系统与打磨（2 周）**  
设计令牌落地、玻璃面板与霓虹语义化应用、流式体验与减少动态偏好、空状态与引导流、sidecar 健康状态指示。

**M5 — 远程模式与加固发布（2–3 周）**  
JWT 认证 + PostgreSQL/Redis 远程存储 + Vault/KMS 密钥后端 + OpenTelemetry/Langfuse 接入 + 安全回归测试 + macOS 公证 / Windows 签名 + 自动更新。


## 12. 关键风险与规避

| 风险 | 规避 |
|---|---|
| Electron 主版本迭代快，滑入 EOL | CI 锁定支持窗口 + 监控安全公告，禁止发布 EOL 版本 |
| Sidecar 启动失败或崩溃导致应用不可用 | 主进程实现崩溃重启（指数退避）+ 用户可见错误状态 + 回退到“仅本地 UI”模式 |
| PyInstaller 打包遗漏 Python 隐藏依赖 | CI 对冻结产物运行集成测试，而非只测源码 |
| 服务端密钥在内存转储中泄露 | 加密落库 + 解密后仅在请求作用域内持有 + 日志脱敏 + 生产禁用调试中间件输出请求体 |
| 远程模式 JWT 被盗用 | 短过期 + refresh token 轮换 + 服务端可撤销 + 强制 HTTPS |
| `VideoFrame` 跨 contextBridge 导致隔离绕过（CVE-2026-34780） | 视频处理留在服务端，渲染进程只接收缩略图或 `ArrayBuffer` |
| ffmpeg 未安装或版本不兼容 | 随 sidecar 打包平台特定 ffmpeg 二进制；启动时 `ffprobe -version` 自检 |
| SSE 经反向代理被缓冲 | 强制 `X-Accel-Buffering: no` + 部署文档说明 Nginx `proxy_buffering off` |
| 适配器直接导入供应商 SDK 导致耦合 | CI lint 规则禁止 `app/services/` 与 `app/api/` 中出现 `import openai` / `import anthropic` |
| 渲染进程被攻破后直连供应商或绕过审计 | 渲染进程不直接访问 localhost 与外部域名；CSP `connect-src 'self'`；所有请求经主进程代理并附加认证头 |

**是否使用 LiteLLM**：如果目标是“自托管、数据主权、覆盖 100+ 供应商”，LiteLLM 是经过验证的选项。本项目选择**自建适配器层**，原因是：(1) 能力门控与视频原生/帧采样双路径需要深度定制，LiteLLM 的抽象未必能干净表达；(2) 密钥存储与安全审计需要完全可控的代码路径；(3) 四个适配器 + openai-compatible 对“常用供应商”覆盖足够。若后续需快速扩展到长尾供应商，可在 `OpenAICompatibleAdapter` 之下引入 LiteLLM 作为可选后端，但不作为核心依赖。