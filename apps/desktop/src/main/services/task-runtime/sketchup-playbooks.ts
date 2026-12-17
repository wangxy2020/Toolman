/**
 * Short SketchUp execution playbooks loaded into the planner by goal type.
 * Distilled from skills/sketchup + harness constraints — not full skill dumps.
 */

export type SketchUpPlaybookId = 'parse' | 'confirm_execute' | 'branch_edit' | 'room_shell'

const PLAYBOOKS: Record<SketchUpPlaybookId, string> = {
  parse: [
    '【SketchUp playbook: parse】',
    '- 先写识别报告和 source_interpretation（候选几何），再写入 design_model。',
    '- source_interpretation 不是权威；禁止把 coarse import / 6×4 壳当识别完成。',
    '- 用户只要求解析时，禁止 execute_project_model / build_and_execute_rectangular_space / create_rectangular_room。',
    '- requested_mode=standard 若 actual_mode=coarse（imported_quality_gap / modeling_allowed=false）→ 未完成识别。',
    '- 光栅 OCR 报告 parse_level=ocr_inventory 不等于矢量几何；needs_vision 时禁止报落模完成。',
  ].join('\n'),
  confirm_execute: [
    '【SketchUp playbook: confirm→落模】',
    '- design_model 为权威几何；SI 仅候选。落模前须拓扑/QA 通过。',
    '- 必须 execute_project_model(clean_before_execute=true)，且在 organize 之前。',
    '- CAD 落模用 wall+openings 编译路径；不要散装 invent create_door/create_window 代替洞口。',
    '- geometry_qa_failed / topology_qa_failed / openings_qa_failed / furniture_clearance_failed / imported_quality_gap 视为失败，不可报建模成功。',
    '- CAD 完整落模要求 metadata.topology.status=validated（未宿主洞口阻断）。',
    '- 可选 L5：compare_floorplan_to_screenshot（图纸 vs 截图轻量对照）；关注 component_execution_metrics。',
  ].join('\n'),
  branch_edit: [
    '【SketchUp playbook: branch-edit】',
    '- 局部改：resolve_entities / get_selection_info → move/rotate/rename/delete/set_layer。',
    '- 开门开窗仅针对已有墙实体；南墙等具名墙先 resolve living_room_south。',
    '- 禁止 import_* / execute_project_model / build_and_execute_*。',
  ].join('\n'),
  room_shell: [
    '【SketchUp playbook: room-shell】',
    '- 无图纸矩形房：build_and_execute_rectangular_space（隔离 CAD 墙，不 hydrate SI）。',
    '- 同句门+窗：create_rectangular_room(include_door/window)。',
    '- 禁止走整户 execute_project_model 回放旧 CAD。',
  ].join('\n'),
}

export function selectSketchUpPlaybookIds(goal: string): SketchUpPlaybookId[] {
  const text = goal.trim()
  if (!text) return []
  const ids: SketchUpPlaybookId[] = []
  const asksToModel =
    /确认|确定|建模|落模|执行项目模型|固化项目模型|继续落模|按解析.*建模/i.test(text) &&
    !/仅识别|只要报告|不要建模/i.test(text)
  if (
    /平面图|户型|图纸|dwg|dxf|\.pdf|识别|解析|floor\s*plan/i.test(text) &&
    (!asksToModel || /建模|落模/.test(text))
  ) {
    ids.push('parse')
  }
  if (asksToModel) ids.push('confirm_execute')
  if (
    (/(?:建|创建|搭|画).{0,40}(?:矩形)?(?:房间|空间)|四面墙|整房|矩形房/i.test(text) ||
      (/(?:房间|空间)/.test(text) && /\d/.test(text) && /宽|深|长|高|[x×*]/.test(text))) &&
    !/平面图|户型|图纸|dwg|dxf/i.test(text)
  ) {
    ids.push('room_shell')
  }
  if (
    /左移|右移|旋转|改名|删除|图层|选中|开门|开窗|开洞|缩放|复制|材质/i.test(text) &&
    !/平面图|户型|整房落模/i.test(text)
  ) {
    ids.push('branch_edit')
  }
  return ids
}

export function buildSketchUpPlaybookSection(goal: string): string {
  const ids = selectSketchUpPlaybookIds(goal)
  if (ids.length === 0) return ''
  return ids.map((id) => PLAYBOOKS[id]).join('\n\n')
}
