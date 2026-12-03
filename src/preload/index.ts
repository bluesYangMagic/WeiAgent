/**
 * 预加载脚本：通过 contextBridge 暴露受限的 IPC API。
 *
 * 渲染进程在沙箱中运行，无法直接访问 Node、文件系统或网络；这里把
 * `WeiAgentApi` 的每个方法映射为一次 `ipcRenderer.invoke`，并把事件订阅
 * 包装成返回取消函数的 `on*`，避免向渲染进程泄露 ipcRenderer 本身。
 */
import { contextBridge, ipcRenderer } from 'electron'
import { CHANNELS } from '../shared/ipc/channels'
import type { WeiAgentApi } from '../shared/ipc/api'

const api: WeiAgentApi = {
  app: {
    platform: () => Promise.resolve(process.platform),
    getStatus: () => ipcRenderer.invoke(CHANNELS.APP_STATUS_GET),
    copyText: (text) => ipcRenderer.invoke(CHANNELS.APP_COPY_TEXT, { text }),
    saveMedia: (attachmentId) =>
      ipcRenderer.invoke(CHANNELS.APP_SAVE_MEDIA, { attachmentId }),
    saveText: (input) => ipcRenderer.invoke(CHANNELS.APP_SAVE_TEXT, input),
    setZoom: (scale) => ipcRenderer.invoke(CHANNELS.APP_SET_ZOOM, { scale }),
    onZoom: (cb) => {
      const listener = (_event: unknown, payload: { scale: number }): void =>
        cb(payload.scale)
      ipcRenderer.on(CHANNELS.APP_ZOOM_CHANGED, listener)
      return () => ipcRenderer.removeListener(CHANNELS.APP_ZOOM_CHANGED, listener)
    },
    setCanvasZoomCapture: (active) =>
      ipcRenderer.invoke(CHANNELS.APP_SET_CANVAS_ZOOM_CAPTURE, { active }),
    onCanvasZoomShortcut: (cb) => {
      const listener = (
        _event: unknown,
        payload: Parameters<typeof cb>[0]
      ): void => cb(payload)
      ipcRenderer.on(CHANNELS.CANVAS_ZOOM_SHORTCUT, listener)
      return () =>
        ipcRenderer.removeListener(CHANNELS.CANVAS_ZOOM_SHORTCUT, listener)
    },
    onStatus: (cb) => {
      // 丢弃 Electron 的 event 对象，只把状态数据交给回调。
      const listener = (_event: unknown, status: Parameters<typeof cb>[0]): void => cb(status)
      ipcRenderer.on(CHANNELS.APP_STATUS, listener)
      return () => ipcRenderer.removeListener(CHANNELS.APP_STATUS, listener)
    }
  },
  chat: {
    send: (request) => ipcRenderer.invoke(CHANNELS.CHAT_SEND, request),
    regenerate: (request) => ipcRenderer.invoke(CHANNELS.CHAT_REGENERATE, request),
    cancel: (requestId) => ipcRenderer.invoke(CHANNELS.CHAT_CANCEL, { requestId }),
    onStream: (cb) => {
      const listener = (_event: unknown, push: Parameters<typeof cb>[0]): void => cb(push)
      ipcRenderer.on(CHANNELS.CHAT_STREAM, listener)
      return () => ipcRenderer.removeListener(CHANNELS.CHAT_STREAM, listener)
    }
  },
  generation: {
    start: (request) => ipcRenderer.invoke(CHANNELS.GENERATION_START, request),
    retry: (request) => ipcRenderer.invoke(CHANNELS.GENERATION_RETRY, request),
    cancel: (requestId) =>
      ipcRenderer.invoke(CHANNELS.GENERATION_CANCEL, { requestId }),
    onProgress: (cb) => {
      const listener = (_event: unknown, push: Parameters<typeof cb>[0]): void =>
        cb(push)
      ipcRenderer.on(CHANNELS.GENERATION_STREAM, listener)
      return () => ipcRenderer.removeListener(CHANNELS.GENERATION_STREAM, listener)
    }
  },
  conversations: {
    list: () => ipcRenderer.invoke(CHANNELS.CONVERSATION_LIST),
    create: (input) => ipcRenderer.invoke(CHANNELS.CONVERSATION_CREATE, input),
    rename: (input) => ipcRenderer.invoke(CHANNELS.CONVERSATION_RENAME, input),
    remove: (id) => ipcRenderer.invoke(CHANNELS.CONVERSATION_DELETE, { id }),
    messages: (id) => ipcRenderer.invoke(CHANNELS.CONVERSATION_MESSAGES, { id }),
    setModel: (input) => ipcRenderer.invoke(CHANNELS.CONVERSATION_SET_MODEL, input),
    setSkills: (input) => ipcRenderer.invoke(CHANNELS.CONVERSATION_SET_SKILLS, input)
  },
  providers: {
    list: () => ipcRenderer.invoke(CHANNELS.PROVIDER_LIST),
    test: (input) => ipcRenderer.invoke(CHANNELS.PROVIDER_TEST, input),
    setKey: (input) => ipcRenderer.invoke(CHANNELS.PROVIDER_SET_KEY, input),
    deleteKey: (providerId) => ipcRenderer.invoke(CHANNELS.PROVIDER_DELETE_KEY, { providerId }),
    refreshModels: (providerId) =>
      ipcRenderer.invoke(CHANNELS.PROVIDER_REFRESH_MODELS, { providerId }),
    setCapabilities: (input) =>
      ipcRenderer.invoke(CHANNELS.PROVIDER_SET_CAPABILITIES, input)
  },
  messages: {
    setFeedback: (input) => ipcRenderer.invoke(CHANNELS.MESSAGE_SET_FEEDBACK, input)
  },
  attachments: {
    pick: (input) => ipcRenderer.invoke(CHANNELS.ATTACHMENT_PICK, input),
    upload: (input) => ipcRenderer.invoke(CHANNELS.ATTACHMENT_UPLOAD, input)
  },
  settings: {
    get: () => ipcRenderer.invoke(CHANNELS.SETTINGS_GET),
    set: (patch) => ipcRenderer.invoke(CHANNELS.SETTINGS_SET, patch)
  },
  skills: {
    list: () => ipcRenderer.invoke(CHANNELS.SKILL_LIST),
    save: (input) => ipcRenderer.invoke(CHANNELS.SKILL_SAVE, input),
    remove: (input) => ipcRenderer.invoke(CHANNELS.SKILL_DELETE, input),
    setDefault: (input) => ipcRenderer.invoke(CHANNELS.SKILL_SET_DEFAULT, input),
    onChanged: (cb) => {
      const listener = (_event: unknown, push: Parameters<typeof cb>[0]): void =>
        cb(push)
      ipcRenderer.on(CHANNELS.SKILL_CHANGED, listener)
      return () => ipcRenderer.removeListener(CHANNELS.SKILL_CHANGED, listener)
    }
  },
  workspace: {
    list: (input) => ipcRenderer.invoke(CHANNELS.WORKSPACE_LIST, input),
    get: (input) => ipcRenderer.invoke(CHANNELS.WORKSPACE_GET, input),
    create: (input) => ipcRenderer.invoke(CHANNELS.WORKSPACE_CREATE, input),
    rename: (input) => ipcRenderer.invoke(CHANNELS.WORKSPACE_RENAME, input),
    remove: (input) => ipcRenderer.invoke(CHANNELS.WORKSPACE_DELETE, input),
    saveCanvas: (input) => ipcRenderer.invoke(CHANNELS.WORKSPACE_SAVE_CANVAS, input),
    setModel: (input) => ipcRenderer.invoke(CHANNELS.WORKSPACE_SET_MODEL, input),
    setMode: (input) => ipcRenderer.invoke(CHANNELS.WORKSPACE_SET_MODE, input),
    setSkills: (input) => ipcRenderer.invoke(CHANNELS.WORKSPACE_SET_SKILLS, input),
    exportCanvas: (input) => ipcRenderer.invoke(CHANNELS.WORKSPACE_EXPORT, input),
    messages: (input) => ipcRenderer.invoke(CHANNELS.WORKSPACE_MESSAGES, input),
    uploadAsset: (input) => ipcRenderer.invoke(CHANNELS.WORKSPACE_UPLOAD_ASSET, input),
    pickReference: (input) => ipcRenderer.invoke(CHANNELS.WORKSPACE_PICK_REFERENCE, input),
    pickAttachments: (input) =>
      ipcRenderer.invoke(CHANNELS.WORKSPACE_PICK_ATTACHMENTS, input),
    uploadAttachment: (input) =>
      ipcRenderer.invoke(CHANNELS.WORKSPACE_UPLOAD_ATTACHMENT, input),
    send: (input) => ipcRenderer.invoke(CHANNELS.WORKSPACE_SEND, input),
    cancel: (input) => ipcRenderer.invoke(CHANNELS.WORKSPACE_CANCEL, input),
    onStream: (cb) => {
      const listener = (_event: unknown, push: Parameters<typeof cb>[0]): void => cb(push)
      ipcRenderer.on(CHANNELS.WORKSPACE_STREAM, listener)
      return () => ipcRenderer.removeListener(CHANNELS.WORKSPACE_STREAM, listener)
    },
    onCanvas: (cb) => {
      const listener = (_event: unknown, push: Parameters<typeof cb>[0]): void => cb(push)
      ipcRenderer.on(CHANNELS.WORKSPACE_CANVAS, listener)
      return () => ipcRenderer.removeListener(CHANNELS.WORKSPACE_CANVAS, listener)
    }
  },
  code: {
    pickRoot: (input) => ipcRenderer.invoke(CHANNELS.CODE_PICK_ROOT, input),
    tree: (input) => ipcRenderer.invoke(CHANNELS.CODE_TREE, input),
    read: (input) => ipcRenderer.invoke(CHANNELS.CODE_READ, input),
    write: (input) => ipcRenderer.invoke(CHANNELS.CODE_WRITE, input),
    run: (input) => ipcRenderer.invoke(CHANNELS.CODE_RUN, input),
    cancelRun: (input) => ipcRenderer.invoke(CHANNELS.CODE_CANCEL_RUN, input),
    onOutput: (cb) => {
      const listener = (_event: unknown, push: Parameters<typeof cb>[0]): void => cb(push)
      ipcRenderer.on(CHANNELS.CODE_OUTPUT, listener)
      return () => ipcRenderer.removeListener(CHANNELS.CODE_OUTPUT, listener)
    },
    generate: (input) => ipcRenderer.invoke(CHANNELS.CODE_GENERATE, input),
    preview: (input) => ipcRenderer.invoke(CHANNELS.CODE_PREVIEW, input),
    compare: (input) => ipcRenderer.invoke(CHANNELS.CODE_COMPARE, input),
    chatSend: (input) => ipcRenderer.invoke(CHANNELS.CODE_CHAT_SEND, input),
    chatSetMode: (input) =>
      ipcRenderer.invoke(CHANNELS.CODE_CHAT_SET_MODE, input),
    chatCancel: (input) => ipcRenderer.invoke(CHANNELS.CODE_CHAT_CANCEL, input),
    chatMessages: (input) => ipcRenderer.invoke(CHANNELS.CODE_CHAT_MESSAGES, input),
    onChatStream: (cb) => {
      const listener = (_event: unknown, push: Parameters<typeof cb>[0]): void =>
        cb(push)
      ipcRenderer.on(CHANNELS.CODE_CHAT_STREAM, listener)
      return () => ipcRenderer.removeListener(CHANNELS.CODE_CHAT_STREAM, listener)
    }
  }
}

// 挂载为 `window.api`；渲染进程只能看到这层封装，拿不到 ipcRenderer。
contextBridge.exposeInMainWorld('api', api)
