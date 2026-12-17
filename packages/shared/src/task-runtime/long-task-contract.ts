/**
 * Shared long-task contract.
 *
 * Generic long tasks keep planner / execute / reflect.
 * SketchUp modeling is one domain task: one drawing identity, one design_model,
 * confirmation continues the same task, and completion only checks evidence this
 * task actually required.
 */

export type LongTaskKind = 'generic' | 'sketchup-parse' | 'sketchup-model' | 'sketchup-edit'

export function looksLikeBareConfirmUtterance(text: string): boolean {
  const line = text.trim().split('\n')[0]?.trim() ?? ''
  return /^(确定|确认|确认落模|确认，进行落模|确认后落模|好的|可以|行|ok|okay|yes)[.!。！]?$/i.test(line)
}

export function looksLikeLongTaskContinueIntent(text: string): boolean {
  const trimmed = text.trim()
  if (looksLikeBareConfirmUtterance(trimmed)) return true
  return /继续|未完成步骤|下一步|恢复任务|接着做|再试|重试|按解析.*建模|确认分区.*建模|按.*报告.*建模/i.test(trimmed)
}

export function priorLooksLikeParseConfirmation(prior: string): boolean {
  return /识别完成|落模前请确认|请确认|待确认|source_interpretation|floorplan_parse_report|识别报告|建议的建模路径|建模路径/i.test(
    prior,
  )
}
