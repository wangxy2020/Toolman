import type { TaskPlanStep } from '@toolman/shared'

import { encodeMcpToolName } from '../mcp-tool-utils'
import {
  SELECTION_PLACEHOLDER,
  parseOffsetMm,
  resolveDelta,
  tryMatchSketchUpBranchEditMacro,
} from './branch-edit-macros'
import {
  looksLikeSketchUpFloorplanModelGoal,
  looksLikeSketchUpFloorplanParseOnlyGoal,
  sketchUpUserIntentText,
} from './planner/plan-repair-goals'

export const SKETCHUP_SLOT_TEMPLATE_IDS = [
  'translate',
  'rotate',
  'rename',
  'set_layer',
  'organize',
  'scale',
  'delete',
  'copy',
] as const

export type SketchUpSlotTemplateId = (typeof SKETCHUP_SLOT_TEMPLATE_IDS)[number]

export type SketchUpSlotFill = {
  templateId: SketchUpSlotTemplateId
  slots: Record<string, string | number | boolean | null | undefined>
}

export type SketchUpSlotValidation =
  | { ok: true; fill: SketchUpSlotFill }
  | { ok: false; reason: string }

const REQUIRED_SLOTS: Record<SketchUpSlotTemplateId, string[]> = {
  translate: ['delta_x', 'delta_y', 'delta_z'],
  rotate: ['angle'],
  rename: ['name'],
  set_layer: ['layer'],
  organize: [],
  scale: ['scale'],
  delete: [],
  copy: ['delta_x', 'delta_y', 'delta_z'],
}

function su(tool: string): string {
  return encodeMcpToolName('sketchup-mcp-server', tool)
}

function selectionStep(): TaskPlanStep {
  return {
    kind: 'tool',
    title: '读取选中对象',
    description: '读取当前选中实体；请先在 SketchUp 中选中要改的对象。',
    tool: {
      toolName: su('get_selection_info'),
      argsJson: JSON.stringify({ limit: 20 }),
    },
  }
}

/** Validate slot fill — missing required slots must not call tools. */
export function validateSketchUpSlotFill(raw: unknown): SketchUpSlotValidation {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, reason: '槽位结果无效：需要 { templateId, slots }' }
  }
  const row = raw as { templateId?: unknown; slots?: unknown }
  const templateId = String(row.templateId ?? '').trim() as SketchUpSlotTemplateId
  if (!SKETCHUP_SLOT_TEMPLATE_IDS.includes(templateId)) {
    return { ok: false, reason: `未知模板 id：${templateId || '(空)'}` }
  }
  const slots =
    row.slots && typeof row.slots === 'object' && !Array.isArray(row.slots)
      ? (row.slots as Record<string, unknown>)
      : {}
  const missing = REQUIRED_SLOTS[templateId].filter((key) => {
    const value = slots[key]
    return value == null || value === ''
  })
  if (missing.length > 0) {
    return { ok: false, reason: `缺少必填槽：${missing.join(', ')}` }
  }
  return {
    ok: true,
    fill: {
      templateId,
      slots: slots as SketchUpSlotFill['slots'],
    },
  }
}

/** Compile validated slots into deterministic tool steps (selection-based). */
export function compileSketchUpSlotFill(fill: SketchUpSlotFill): TaskPlanStep[] {
  const s = fill.slots
  switch (fill.templateId) {
    case 'organize':
      return [
        {
          kind: 'tool',
          title: '按类型创建群组',
          tool: {
            toolName: su('organize_project_entities'),
            argsJson: JSON.stringify({
              project_path: '.',
              scheme: 'by_category',
              max_depth: 3,
              include_structure: true,
              force: true,
              dry_run: false,
              use_scene_fallback: true,
            }),
          },
        },
      ]
    case 'translate':
      return [
        selectionStep(),
        {
          kind: 'tool',
          title: '平移选中对象',
          tool: {
            toolName: su('move_entity'),
            argsJson: JSON.stringify({
              entity_ids: [SELECTION_PLACEHOLDER],
              delta_x: Number(s.delta_x) || 0,
              delta_y: Number(s.delta_y) || 0,
              delta_z: Number(s.delta_z) || 0,
            }),
          },
        },
      ]
    case 'rotate':
      return [
        selectionStep(),
        {
          kind: 'tool',
          title: '旋转选中对象',
          tool: {
            toolName: su('rotate_entity'),
            argsJson: JSON.stringify({
              entity_ids: [SELECTION_PLACEHOLDER],
              center_x: 0,
              center_y: 0,
              center_z: 0,
              axis: String(s.axis ?? '+z'),
              angle: Number(s.angle) || 90,
              use_selection_center: true,
            }),
          },
        },
      ]
    case 'rename':
      return [
        selectionStep(),
        {
          kind: 'tool',
          title: '重命名选中对象',
          tool: {
            toolName: su('rename_entity'),
            argsJson: JSON.stringify({
              entity_ids: [SELECTION_PLACEHOLDER],
              name: String(s.name ?? '').trim(),
            }),
          },
        },
      ]
    case 'set_layer':
      return [
        selectionStep(),
        {
          kind: 'tool',
          title: '设置选中对象图层',
          tool: {
            toolName: su('set_layer'),
            argsJson: JSON.stringify({
              entity_ids: [SELECTION_PLACEHOLDER],
              layer: String(s.layer ?? '').trim(),
            }),
          },
        },
      ]
    case 'scale':
      return [
        selectionStep(),
        {
          kind: 'tool',
          title: '缩放选中对象',
          tool: {
            toolName: su('scale_entity'),
            argsJson: JSON.stringify({
              entity_ids: [SELECTION_PLACEHOLDER],
              center_x: 0,
              center_y: 0,
              center_z: 0,
              scale: Number(s.scale) || 1.2,
              use_selection_center: true,
            }),
          },
        },
      ]
    case 'delete':
      return [
        selectionStep(),
        {
          kind: 'tool',
          title: '删除选中对象',
          tool: {
            toolName: su('delete_entity'),
            argsJson: JSON.stringify({ entity_ids: [SELECTION_PLACEHOLDER] }),
          },
        },
      ]
    case 'copy':
      return [
        selectionStep(),
        {
          kind: 'tool',
          title: '复制并偏移选中对象',
          tool: {
            toolName: su('copy_entity'),
            argsJson: JSON.stringify({
              entity_ids: [SELECTION_PLACEHOLDER],
              delta_x: Number(s.delta_x) || 0,
              delta_y: Number(s.delta_y) || 0,
              delta_z: Number(s.delta_z) || 0,
            }),
          },
        },
      ]
    default:
      return []
  }
}

/**
 * Heuristic slot fill from user text when macros miss but intent is clear enough.
 * Does not call an LLM — used as fallback compiler before free branch planning.
 */
export function tryHeuristicSketchUpSlotFill(userText: string): SketchUpSlotValidation | null {
  // Macros already cover the common paths; only fill when macro missed.
  if (tryMatchSketchUpBranchEditMacro(userText)) return null

  // Prior-run digests mention organize_project_entities. The sentence the user
  // just sent is the modeling request, not an Outliner edit.
  if (
    looksLikeSketchUpFloorplanModelGoal(userText) ||
    looksLikeSketchUpFloorplanParseOnlyGoal(userText)
  ) {
    return null
  }

  const text = sketchUpUserIntentText(userText)
  if (!text) return null

  if (/整理|分组|群组|organize/i.test(text) && /组件|实体|模型|outliner/i.test(text)) {
    return validateSketchUpSlotFill({ templateId: 'organize', slots: {} })
  }

  const rename =
    text.match(/改名为\s*[「"']?([^」"'\n]+)[」"']?/) ??
    text.match(/重命名为\s*[「"']?([^」"'\n]+)[」"']?/)
  if (rename?.[1]) {
    return validateSketchUpSlotFill({ templateId: 'rename', slots: { name: rename[1].trim() } })
  }

  const layer =
    text.match(/(?:放到|设到|设为|移到)\s*[「"']?([^」"'\s]+)[」"']?\s*(?:层|图层)/i)
  if (layer?.[1]) {
    return validateSketchUpSlotFill({ templateId: 'set_layer', slots: { layer: layer[1].trim() } })
  }

  const delta = resolveDelta(text)
  if (delta && /移动|挪|偏移|左|右|上|下|前|后/i.test(text)) {
    return validateSketchUpSlotFill({
      templateId: 'translate',
      slots: { delta_x: delta.x, delta_y: delta.y, delta_z: delta.z },
    })
  }

  const angle = text.match(/旋转\s*(-?\d+(?:\.\d+)?)/)
  if (angle) {
    return validateSketchUpSlotFill({
      templateId: 'rotate',
      slots: { angle: Number(angle[1]) },
    })
  }

  const scale = text.match(/(?:放大|缩小|缩放)\s*(?:到|为)?\s*(\d+(?:\.\d+)?)/)
  if (scale) {
    return validateSketchUpSlotFill({
      templateId: 'scale',
      slots: { scale: Number(scale[1]) },
    })
  }

  void parseOffsetMm
  return null
}

/** Prompt fragment: LLM may only emit templateId + slots JSON. */
export function sketchUpSlotFillSystemHint(): string {
  return [
    'SketchUp 分支编辑：只输出 JSON 对象 { "templateId": "...", "slots": { ... } }。',
    `允许的 templateId：${SKETCHUP_SLOT_TEMPLATE_IDS.join(', ')}。`,
    '禁止输出 toolName / 工具名 / 任意 MCP 调用。缺槽时也不要编造工具链。',
    'translate/copy 需要 delta_x/delta_y/delta_z（毫米）；rotate 需要 angle；rename 需要 name；set_layer 需要 layer；scale 需要 scale。',
  ].join('\n')
}
