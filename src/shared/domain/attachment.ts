/**
 * 附件的领域类型。
 *
 * 只描述跨进程传递的元数据；文件本体由侧车保存在本地上传目录中。
 */

/** 附件类别；决定侧车如何预处理以及模型需要哪种输入能力。 */
export type AttachmentKind = 'image' | 'document' | 'video'

/** 一个已上传附件的元数据，主进程持久化后随消息一起返回渲染进程。 */
export interface AttachmentMeta {
  /** 侧车生成的附件 ID，同时是上传目录名。 */
  id: string
  /** 展示与下载使用的文件名。 */
  name: string
  /** 归一化后的 MIME 类型。 */
  mime: string
  /** 原始文件字节数。 */
  size: number
  /** 附件类别。 */
  kind: AttachmentKind
  /** 图片/视频缩略图的 data URL；文档通常没有。 */
  thumbnailDataUrl?: string
  /** 预处理阶段的非致命提示（例如视频抽帧失败），随元数据持久化到本地。 */
  warning?: string
  /** 上传时间的 ISO 8601 字符串。 */
  createdAt: string
}
