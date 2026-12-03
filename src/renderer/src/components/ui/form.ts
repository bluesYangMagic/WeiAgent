/**
 * 表单控件的共享样式类。
 *
 * 供原生 input/textarea 与说明文字复用，保持各页面表单外观一致。
 */

/** 输入框基础样式。 */
export const inputClass =
  'w-full rounded-lg border border-border-strong bg-field px-3 py-2 text-sm text-text-primary placeholder:text-text-muted transition-colors hover:border-primary/30 focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary/50 disabled:opacity-50'

/** 字段标签样式。 */
export const labelClass = 'mb-1.5 block text-xs font-medium tracking-wide text-text-secondary'

/** 字段下方提示文字样式。 */
export const hintClass = 'mt-1.5 text-[11px] leading-relaxed text-text-muted'
