/**
 * IPC 通道名常量表。
 *
 * 主进程注册处理器、预加载脚本白名单与渲染进程调用都引用同一份常量，
 * 避免字符串拼写不一致导致的静默失效。
 */

export const CHANNELS = {
  // 应用级：状态查询、复制文本、另存生成媒体
  APP_STATUS: 'app:status',
  APP_STATUS_GET: 'app:status:get',
  APP_COPY_TEXT: 'app:copy-text',
  APP_SAVE_MEDIA: 'app:save-media',
  APP_SAVE_TEXT: 'app:save-text',
  APP_SET_ZOOM: 'app:set-zoom',
  APP_ZOOM_CHANGED: 'app:zoom-changed',
  APP_SET_CANVAS_ZOOM_CAPTURE: 'app:set-canvas-zoom-capture',
  CANVAS_ZOOM_SHORTCUT: 'canvas:zoom-shortcut',

  // 聊天：发送、取消、重新生成（主进程 → 渲染进程的流式事件走 CHAT_STREAM）
  CHAT_SEND: 'chat:send',
  CHAT_CANCEL: 'chat:cancel',
  CHAT_REGENERATE: 'chat:regenerate',
  CHAT_STREAM: 'chat:stream',

  // 消息反馈（点赞/点踩）
  MESSAGE_SET_FEEDBACK: 'message:set-feedback',

  // 图片/视频生成：启动、重试、取消与进度推送
  GENERATION_START: 'generation:start',
  GENERATION_RETRY: 'generation:retry',
  GENERATION_CANCEL: 'generation:cancel',
  GENERATION_STREAM: 'generation:stream',

  // 会话增删改查与模型切换
  CONVERSATION_LIST: 'conversation:list',
  CONVERSATION_CREATE: 'conversation:create',
  CONVERSATION_RENAME: 'conversation:rename',
  CONVERSATION_DELETE: 'conversation:delete',
  CONVERSATION_MESSAGES: 'conversation:messages',
  CONVERSATION_SET_MODEL: 'conversation:set-model',

  // 供应商配置：列表、连通性测试、Key 管理与模型刷新
  PROVIDER_LIST: 'provider:list',
  PROVIDER_TEST: 'provider:test',
  PROVIDER_SET_KEY: 'provider:setKey',
  PROVIDER_DELETE_KEY: 'provider:deleteKey',
  PROVIDER_REFRESH_MODELS: 'provider:refreshModels',
  PROVIDER_SET_CAPABILITIES: 'provider:set-capabilities',

  // 附件：打开文件选择器上传、粘贴内容上传
  ATTACHMENT_PICK: 'attachment:pick',
  ATTACHMENT_UPLOAD: 'attachment:upload',

  // 设置读写
  SETTINGS_GET: 'settings:get',
  SETTINGS_SET: 'settings:set',
  SKILL_LIST: 'skill:list',
  SKILL_SAVE: 'skill:save',
  SKILL_DELETE: 'skill:delete',
  SKILL_SET_DEFAULT: 'skill:set-default',
  SKILL_CHANGED: 'skill:changed',
  CONVERSATION_SET_SKILLS: 'conversation:set-skills',

  // 工作台：工作区 CRUD、画布保存、资产、对话与推送
  WORKSPACE_LIST: 'workspace:list',
  WORKSPACE_GET: 'workspace:get',
  WORKSPACE_CREATE: 'workspace:create',
  WORKSPACE_RENAME: 'workspace:rename',
  WORKSPACE_DELETE: 'workspace:delete',
  WORKSPACE_SAVE_CANVAS: 'workspace:save-canvas',
  WORKSPACE_SET_MODEL: 'workspace:set-model',
  WORKSPACE_SET_MODE: 'workspace:set-mode',
  WORKSPACE_SET_SKILLS: 'workspace:set-skills',
  WORKSPACE_EXPORT: 'workspace:export',
  WORKSPACE_MESSAGES: 'workspace:messages',
  WORKSPACE_UPLOAD_ASSET: 'workspace:upload-asset',
  WORKSPACE_PICK_REFERENCE: 'workspace:pick-reference',
  WORKSPACE_PICK_ATTACHMENTS: 'workspace:pick-attachments',
  WORKSPACE_UPLOAD_ATTACHMENT: 'workspace:upload-attachment',
  WORKSPACE_SEND: 'workspace:send',
  WORKSPACE_CANCEL: 'workspace:cancel',
  WORKSPACE_STREAM: 'workspace:stream',
  WORKSPACE_CANVAS: 'workspace:canvas',

  // 代码工作区：目录、文件、终端、生成、预览与比对
  CODE_PICK_ROOT: 'code:pick-root',
  CODE_TREE: 'code:tree',
  CODE_READ: 'code:read',
  CODE_WRITE: 'code:write',
  CODE_RUN: 'code:run',
  CODE_CANCEL_RUN: 'code:cancel-run',
  CODE_OUTPUT: 'code:output',
  CODE_GENERATE: 'code:generate',
  CODE_PREVIEW: 'code:preview',
  CODE_COMPARE: 'code:compare',
  CODE_CHAT_SEND: 'code:chat-send',
  CODE_CHAT_CANCEL: 'code:chat-cancel',
  CODE_CHAT_MESSAGES: 'code:chat-messages',
  CODE_CHAT_STREAM: 'code:chat-stream',
  CODE_CHAT_SET_MODE: 'code:chat-set-mode'
} as const

/** 所有合法通道名的联合类型。 */
export type ChannelName = (typeof CHANNELS)[keyof typeof CHANNELS]
