/**
 * 代码计划执行指令。
 *
 * 用户逐项确认计划后，把计划连同“一次提交全部文件”的约束发回自动模式，
 * 避免只执行第一步；超过单次提案上限时要求说明剩余步骤并提示继续。
 */
import { LIMITS } from '../constants/limits'
import type { CodePlan } from '../domain/workspace'

/** 根据已确认计划构造自动执行指令。 */
export function buildCodePlanInstruction(plan: CodePlan): string {
  const max = LIMITS.maxProposalFiles
  return [
    '用户已确认以下代码改造步骤。请只执行下面列出的步骤，不要执行未列出的计划步骤。',
    '请切换到自动执行：先读取相关文件，再通过 code_propose_edits 提交完整文件内容；用户仍会在 Diff 中确认应用。',
    `请在**同一次** code_propose_edits 调用中提交全部已确认步骤涉及的完整文件（单次最多 ${max} 个），不要只提交第一步。`,
    `若涉及文件超过 ${max} 个，先提交最关键的文件，并在 summary 中列出剩余步骤，提示用户发送「继续」。`,
    '不要声称文件已写入；只有用户应用 Diff 后才会落盘。',
    '```code-plan',
    JSON.stringify(plan),
    '```'
  ].join('\n')
}
