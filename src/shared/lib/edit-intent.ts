/**
 * 判断用户请求是否包含明确的编辑意图。
 *
 * 画布与代码助手共用：编辑意图的请求如果没有产生实际修改，应触发一次纠偏；
 * 纯提问（以问号结尾且没有祈使动词）则不应被强制改成工具调用。
 */

const EDIT_MARKERS =
  /优化|修改|调整|修复|对齐|布局|间隙|间距|填充|添加|新增|插入|删除|移除|替换|生成|重做|重建|改成|改为|移动|缩放|放大|缩小|分布|等距|整理|排布|留白|边距|继续执行|继续修改|继续优化|继续调整|接着做|接着改|padding|margin|spacing|align|distribute|layout|fix|update|resize|replace|add|remove|delete|move/i
const IMPERATIVE_MARKERS =
  /优化|修改|调整|修复|对齐|添加|新增|插入|删除|移除|替换|生成|重做|重建|改成|改为|移动|缩放|放大|缩小|整理|排布|填充|统一|修正|继续执行|继续修改|继续优化|接着做|接着改|fix|update|add|remove|replace|move|resize|align|distribute/i

/** 纯提问（问号结尾且无祈使动词）不算编辑请求。 */
export function looksLikeEditRequest(request: string): boolean {
  const text = request.trim()
  if (!text || !EDIT_MARKERS.test(text)) return false
  if (/[?？]\s*$/.test(text) && !IMPERATIVE_MARKERS.test(text)) return false
  return true
}
