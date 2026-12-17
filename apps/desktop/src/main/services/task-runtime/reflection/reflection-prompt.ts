import type { AgentTask, TaskArtifact, TaskStepRecord } from '@toolman/shared'
import { summarizeStepOutput } from '@toolman/shared'

export function buildReflectionSystemPrompt(allowedToolsHint?: string): string {
  const toolsSection = allowedToolsHint?.trim()
    ? `\n\n${allowedToolsHint.trim()}\n若 verdict 为 replan：nextSteps[].tool.toolName 必须来自上述允许列表（禁止写 skill 名如 sketchup、项目管理 当作工具名）。`
    : ''

  return `你是 Toolman 自主任务反思器。根据任务目标、完成标准、步骤执行结果与产物，评估当前进展并输出**仅包含 JSON 对象**：

{
  "verdict": "pass"|"fail"|"replan"|"continue"|"abort",
  "reason": string,
  "summary"?: string,
  "nextSteps"?: [{ "kind": string, "title": string, "description"?: string, "tool"?: { "toolName": string, "argsJson": string } }]
}

语言：reason、summary、nextSteps.title/description **必须使用简体中文**；不要输出英文段落或英文复述工具日志。

verdict 含义：
- pass：目标**与完成标准**均已达成（**必须**有真实产物或工具输出可验证；禁止仅凭推测 pass）
- continue：进展正常，但尚未完成，可继续执行剩余步骤
- replan：当前计划不足，需要补充/调整后续步骤（提供 nextSteps；优先 1–3 步）
- fail：无法完成目标（reason 说明原因）
- abort：用户目标不应继续（等同 fail）

若存在 completionCriteria，未满足时禁止 pass。
若 verdict 为 replan，nextSteps 必须包含至少一个带 tool 的可执行步骤。

若 steps 中 bash 输出含 ERROR:、或未找到 Excel 文件、或产物文件不存在，verdict 必须为 fail 或 replan，不能 pass。
SketchUp 分组（organize）：summary 只能复述工具 JSON 里的 status / tree 顶层键 / warning（用中文）；organize 不改叶子组件原名，禁止编造「专业分类清单」或声称已重命名组件。
平面图解析/提取：仅有 import_source_pipeline coarse 占位（低置信度矩形壳、无门窗）时禁止 pass；必须有识别报告（floorplan_parse_report.md，矢量几何或视觉读图）才能视为识别完成。解析是长任务：对照叠加图、预览、识别报告、几何 QA 和技能清单核对墙、门、窗、房间和标注。几何 QA 未通过、或图纸有门开启弧但结果没有门时，禁止 pass，应 replan 重新识别、导入并复核。用户只要求解析、且尚未确认该报告时，replan 的 nextSteps 禁止包含 execute_project_model、build_and_execute_rectangular_space、create_rectangular_room。用户已经要求按图纸建模时，识别完成后继续落模。${toolsSection}`
}

const REFLECTION_OUTPUT_CAP_RECENT = 240
const REFLECTION_OUTPUT_CAP_OLD = 80
const REFLECTION_RECENT_STEPS = 4

function formatStep(step: TaskStepRecord, recent: boolean, detailed: boolean) {
  const raw = summarizeStepOutput(step.output, detailed ? 6000 : 200)
  const cap = detailed ? (recent ? 6000 : 2000) : recent ? REFLECTION_OUTPUT_CAP_RECENT : REFLECTION_OUTPUT_CAP_OLD
  const output =
    raw && raw.length > cap ? `${raw.slice(0, cap)}…` : raw
  return {
    title: step.title,
    status: step.status,
    output: output || undefined,
    error: step.error ? String(step.error).slice(0, 160) : undefined,
  }
}

export function buildReflectionUserPrompt(
  task: Pick<AgentTask, 'title' | 'goal' | 'notes' | 'history' | 'metadata'>,
  artifacts: TaskArtifact[],
): string {
  const goal = (task.goal?.trim() || task.title).slice(0, 800)
  const notes = task.notes?.trim()?.slice(0, 400)
  const meta = task.metadata ?? {}
  const toolSteps = task.history.filter((step) => step.kind === 'tool')
  const detailed = meta.floorplanLongTask === true
  const start = Math.max(0, toolSteps.length - (detailed ? 16 : 12))
  const windowed = toolSteps.slice(start)
  const payload = {
    goal,
    notes: notes || undefined,
    completionCriteria:
      typeof meta.completionCriteria === 'string'
        ? meta.completionCriteria.slice(0, 400)
        : undefined,
    steps: windowed.map((step, index) =>
      formatStep(step, index >= windowed.length - (detailed ? 8 : REFLECTION_RECENT_STEPS), detailed),
    ),
    omittedEarlierSteps: start > 0 ? start : undefined,
    artifacts: artifacts.slice(0, 8).map((item) => ({
      name: item.name,
      kind: item.kind,
      relativePath: item.relativePath,
    })),
  }

  const review = typeof meta.floorplanParseReview === 'string' ? meta.floorplanParseReview : ''
  const skill = typeof meta.floorplanSkillChecklist === 'string' ? meta.floorplanSkillChecklist : ''
  return `请评估以下自主任务进展并输出 JSON：\n${JSON.stringify(payload)}${
    review ? `\n\n平面图复核材料：\n${review}` : ''
  }${skill ? `\n\nSketchUp 技能清单：\n${skill}` : ''}`
}
