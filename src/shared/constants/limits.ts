/**
 * 跨进程共享的数值上限与枚举常量。
 *
 * 主进程、渲染进程与侧车都依赖这些边界值做文件大小、字符数与帧数校验，
 * 因此集中在这里，避免各层各写一份导致限制不一致。
 */

/** 附件、生成与消息的统一上限；单位均为字节，字符类上限单位为字符。 */
export const LIMITS = {
  /** 单张图片的最大字节数。 */
  maxImageBytes: 20 * 1024 * 1024,
  /** 单个文档（PDF/Office/纯文本）的最大字节数。 */
  maxDocumentBytes: 50 * 1024 * 1024,
  /** 通过文件选择器上传的单个视频最大字节数。 */
  maxVideoBytes: 500 * 1024 * 1024,
  // 粘贴的数据要经过 contextBridge/IPC 复制，限制比文件选择器更严格以控制内存占用。
  maxPastedVideoBytes: 100 * 1024 * 1024,
  /** 一条消息最多携带的附件数量。 */
  maxAttachmentsPerMessage: 8,
  /** 单次 code_propose_edits 允许提交的文件数。 */
  maxProposalFiles: 20,
  /** 从文档中抽取文本的最大字符数，超出部分丢弃以控制上下文成本。 */
  maxDocumentChars: 120_000,
  /** 单个代码块保存为文本文件的最大字符数。 */
  maxCodeSaveChars: 200_000,
  /** 通过系统剪贴板复制的最大字符数。 */
  maxClipboardChars: 220_000,
  /** 代码块建议文件名的最大字符数。 */
  maxCodeFileNameChars: 120,
  /** 每个视频最多抽取的帧数。 */
  maxVideoFrames: 60,
  /** 视频可内联发送给模型的字节上限，超过则改为抽帧。 */
  maxInlineVideoBytes: 18 * 1024 * 1024,
  /** 图片预处理后长边的最大像素，用于压缩传输体积。 */
  maxImageDimension: 2048,
  /** 附件缩略图长边的最大像素。 */
  maxThumbnailDimension: 320,
  /** 图片/视频生成提示词的最大字符数。 */
  maxGenerationPrompt: 4_000,
  /** 单张生成图片的最大字节数。 */
  maxGeneratedImageBytes: 50 * 1024 * 1024,
  /** 单个生成视频的最大字节数。 */
  maxGeneratedVideoBytes: 500 * 1024 * 1024
} as const

/** AI 技能的校验与文件导入上限。 */
export const SKILL_LIMITS = {
  /** 技能总数上限（更新不占用）。 */
  maxSkills: 50,
  /** 单次请求最多拼接的技能数。 */
  maxActive: 20,
  /** 名称字符数。 */
  nameChars: 60,
  /** 说明字符数。 */
  descriptionChars: 300,
  /** 指令字符数。 */
  instructionsChars: 20_000,
  /** 一次导入最多的原始文件/目录条目。 */
  importFiles: 20,
  /** 单个导入文件的最大字节数。 */
  importBytes: 1_000_000,
  /** 一次导入最多解析出的技能数。 */
  importItems: 100
} as const

/** 图片生成可选的尺寸；`auto` 交给供应商自行决定。 */
export const IMAGE_GENERATION_SIZES = [
  'auto',
  '1024x1024',
  '1792x1024',
  '1024x1792'
] as const

/** 视频生成可选的尺寸（横屏/竖屏）。 */
export const VIDEO_GENERATION_SIZES = ['1280x720', '720x1280'] as const

/** 视频生成可选的时长，单位为秒。 */
export const VIDEO_GENERATION_DURATIONS = [4, 8, 12] as const

/** 允许粘贴/上传的图片 MIME（已归一化，不含 `image/jpg` 等别名）。 */
export const IMAGE_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'] as const
/** 渲染进程侧声明的文档 MIME；完整的 Office 扩展名映射在主进程与侧车中。 */
export const DOCUMENT_MIME_TYPES = [
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'text/plain',
  'text/markdown'
] as const
/** 允许粘贴/上传的视频 MIME。 */
export const VIDEO_MIME_TYPES = ['video/mp4', 'video/quicktime', 'video/webm'] as const
