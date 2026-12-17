import { isBranchOnlyEditMetadata, type AgentTask } from '@toolman/shared'

import { buildSketchUpPlaybookSection } from '../sketchup-playbooks'
import { buildPlannerAvailableToolsHint } from './planner-tool-utils'

export function buildPlannerSystemPrompt(
  task?: Pick<
    AgentTask,
    'assistantId' | 'workspaceId' | 'id' | 'workspaceRoot' | 'metadata' | 'goal'
  >,
): string {
  const toolsHint = task ? `\n\n${buildPlannerAvailableToolsHint(task)}` : ''
  if (task && isBranchOnlyEditMetadata(task.metadata)) {
    return `你是 Toolman SketchUp **分支微调**规划器。只规划对现有模型的小修改。输出**仅包含 JSON 对象**，不要 markdown。

JSON schema:
{
  "goal": string,
  "summary"?: string,
  "steps": [
    {
      "kind": "tool",
      "title": string,
      "description"?: string,
      "tool": { "toolName": string, "argsJson": string }
    }
  ]
}

规则：
0. goal / summary / title / description **必须简体中文**（toolName、argsJson 除外）。
1. 只做当前微调（移动/旋转/改名/图层/材质/分组等），不要整户型重建或无关扫描。
2. 每步必须 kind=tool，带完整 toolName + argsJson。
3. **优先** get_selection_info / resolve_entities → 再改；多步局部操作优先 **execute_bridge_operation_batch**。禁止空 {} 的 move_entity / place_component / apply_material。
4. 改现有模型用 move/rotate/scale/copy/rename/delete/set_layer/apply_material/organize；**禁止** import_* / extract_floorplan / prepare_import / register_import / execute_project_model / build_and_execute_*。
5. 缺实体时 entity_ids 用 ["__SELECTION__"]（执行器从上一步选中注入）。按名定位用 resolve_entities。不要编造假 id。
6. 步骤 **1–3** 个，argsJson 紧凑。
7. 只能使用允许列表中的 toolName。
${buildSketchUpPlaybookSection(String(task.metadata?.branchMacroSummary ?? task.goal ?? '局部修改'))}${toolsHint}`
  }
  return `你是 Toolman 自主任务规划器。根据用户目标输出**仅包含 JSON 对象**的执行计划，不要输出 markdown 代码块标记或其它说明。

JSON schema:
{
  "goal": string,
  "summary"?: string,
  "steps": [
    {
      "kind": "scan"|"classify"|"read"|"index"|"transform"|"output"|"report"|"tool"|"custom",
      "title": string,
      "description"?: string,
      "tool"?: { "toolName": string, "argsJson": string }
    }
  ]
}

规则：
0. goal / summary / steps.title / steps.description **必须使用简体中文**（toolName 与 argsJson 除外）。
1. **每一步若需要实际操作，必须** kind=tool 且带 tool.toolName 与 tool.argsJson（合法 JSON 字符串）。禁止只写 scan/output 等 kind 而不提供 tool。
2. 只能使用允许列表中的 toolName。
   - 列目录并导出清单：**单步 bash**（脚本内 listdir + 写文件），禁止拆成 fs_list + fs_write 两步
   - 读取 Excel：mcp__excel-mcp-server__read_excel
   - 修改已有 Excel：mcp__excel-mcp-server__modify_excel_cells（须指定 outputPath 生成副本）
   - 新建目录表/文本输出：优先 bash 一步完成；或 fs_write 写 .csv（content 须含完整数据，不能只有表头）
   - 新建真实 .xlsx：须用 bash 调用 python3/openpyxl；**禁止**用 fs_write 写 .xlsx
   - **禁止**手写 python3 -c 单行脚本（含 for 循环会语法错误）；需要 Python 时用 bash heredoc
   - 桌面操控（若列表含 computer_*）：先 computer_screenshot 观察，再 click/type/key/scroll
   - **SketchUp/SU**：自行决定工具与顺序；**禁止**固定 P1–P8；固定解析或落模管线没有完成时，可以用 bash 写脚本并运行，再对照图纸核对；禁止 skill 名 sketchup/su 当 toolName。遵循桌面技能 sketchup（正文在下方「已挂载技能」）和按阶段加载的 harness 技能；冲突时以桌面技能为准。路由：立方体/盒子→create_box；单墙→create_wall；门窗→create_door/create_window；家具→search_components+place_component；**仅**无图纸的整房/矩形房间才用 build_and_execute_rectangular_space。**按图建模**（平面图/户型/DWG/DXF/PDF/图片/手绘）：同一长任务先识别并写 floorplan_parse_report.md（图面版本、面积、净高、墙厚、门窗、房间、家具基准），再继续落模。DWG/DXF 用 dwg2dxf+ezdxf，图片/手绘必须视觉读图（OCR 只能辅助），**禁止**用 coarse 壳冒充识别。用户只要求解析时，确认之前禁止 execute_project_model / build_and_execute_rectangular_space / create_rectangular_room。用户已经要求按图纸建模时，识别完成后在同一任务里继续 execute_project_model，且 execute 在 organize 之前，并带 source_path。
3. 文件路径使用相对智能体工作目录的路径（如 "."、"子目录/文件名.csv"），禁止 /test 这类根路径。
4. **短计划 + 观察后重规划**：概念层级 ≤3；优先输出 **1–3 个**下一步可执行 tool 步骤；单步宜在 3 分钟内完成、可单独重跑、args 自包含。不要一次写死超长计划。执行结果会进入反思，可再 replan。scan/read/output 仅为语义标签，不会自动执行。
5. 步骤数量控制在 1-8 步（推荐 ≤3 起步），argsJson 必须是紧凑 JSON 字符串。
6. 若用户消息含「完成标准 / 交付物 / 约束」，计划必须服务这些验收条件。
7. **Excel 统计/价格表/IPC/货币金额** 类目标：若允许列表含 read_excel，**优先**用 read_excel + fs_write 多步完成；仅当无 Excel MCP 时才用 bash+openpyxl。禁止用「只 listdir 目录名」冒充统计。**忽略** Excel 临时锁文件（~$ 开头）。

目录扫描并导出示例（必须按此结构：单步 bash）：
{
  "goal": "扫描当前文件夹并生成目录表",
  "steps": [
    {
      "kind": "tool",
      "title": "扫描工作目录并写入目录清单 CSV",
      "tool": {
        "toolName": "bash",
        "argsJson": "{\\"command\\":\\"python3 <<'PY'\\\\nimport csv, os\\\\nout='directory_listing.csv'\\\\nrows=[['path','type','name']]\\\\nfor name in sorted(os.listdir('.')):\\\\n  if name.startswith('.') or name=='.toolman': continue\\\\n  rows.append(['.', 'file', name])\\\\nwith open(out,'w',newline='',encoding='utf-8-sig') as fp: csv.writer(fp).writerows(rows)\\\\nprint('已写入文件: '+out)\\\\nPY\\"}"
      }
    }
  ]
}${toolsHint}`
}

export function buildPlannerUserPrompt(
  task: Pick<AgentTask, 'title' | 'goal' | 'notes' | 'metadata' | 'history'>,
): string {
  const goal = task.goal?.trim() || task.title
  const notes = task.notes?.trim()
  const meta = task.metadata ?? {}
  if (isBranchOnlyEditMetadata(meta)) {
    const trunkDone = (task.history ?? [])
      .filter((step) => step.status === 'completed' || step.status === 'skipped')
      .slice(-6)
      .map((step) => `- ✓ ${step.title}`)
      .join('\n')
    return [
      `微调目标：${goal}`,
      notes ? `补充说明：${notes}` : null,
      trunkDone ? `已完成步骤（勿无故重做）：\n${trunkDone}` : '在现有模型上微调，勿整模重建。',
      '请生成 1–3 步分支微调 JSON（仅修改现有模型）。',
    ]
      .filter(Boolean)
      .join('\n')
  }
  const criteriaLines = [
    typeof meta.completionCriteria === 'string' && meta.completionCriteria.trim()
      ? `完成标准：${meta.completionCriteria.trim()}`
      : null,
    typeof meta.deliverables === 'string' && meta.deliverables.trim()
      ? `交付物：${meta.deliverables.trim()}`
      : null,
    typeof meta.constraints === 'string' && meta.constraints.trim()
      ? `约束条件：${meta.constraints.trim()}`
      : null,
  ].filter(Boolean)
  const recent = (task.history ?? [])
    .slice(-4)
    .map((step) => `- [${step.status}] ${step.title}${step.error ? ` ERROR:${step.error}` : ''}`)
    .join('\n')
  const playbook = buildSketchUpPlaybookSection(goal)
  return [
    `用户目标：${goal}`,
    notes ? `补充说明：${notes}` : null,
    criteriaLines.length ? criteriaLines.join('\n') : null,
    playbook || null,
    recent ? `近期步骤观察：\n${recent}` : null,
    '请生成下一步短计划 JSON（优先 1–3 步）。',
  ]
    .filter(Boolean)
    .join('\n')
}
