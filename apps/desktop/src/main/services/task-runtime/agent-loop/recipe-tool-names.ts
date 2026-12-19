export const RECIPE_TOOL_NAMES = {
  parsePipeline: 'toolman_floorplan_parse_pipeline',
  modelPipeline: 'toolman_floorplan_model_pipeline',
  parse: 'toolman_floorplan_vector_parse',
  floors: 'toolman_wall_contour_floors',
  ceilings: 'toolman_ceiling_zones',
  finishes: 'toolman_apply_finishes',
  mep: 'toolman_place_mep',
  presentation: 'toolman_capture_presentation',
  walkthrough: 'toolman_export_walkthrough',
  correct: 'toolman_correct_interpretation',
  writeGeometry: 'toolman_write_vision_geometry',
  writeBrief: 'toolman_write_brief_model',
  readModel: 'toolman_read_design_model',
  viewImage: 'toolman_view_image',
  readSkill: 'toolman_read_skill',
  finish: 'toolman_finish_task',
} as const

export function isRecipeTool(name: string): boolean {
  return Object.values(RECIPE_TOOL_NAMES).includes(name as (typeof RECIPE_TOOL_NAMES)[keyof typeof RECIPE_TOOL_NAMES])
}
