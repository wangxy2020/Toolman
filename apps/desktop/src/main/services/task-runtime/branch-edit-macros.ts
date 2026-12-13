import { looksLikeSketchUpOrganizeOnly, type TaskPlanStep } from '@toolman/shared'

import { encodeMcpToolName } from '../mcp-tool-utils'
import {
  matchCreateBoxMacro,
  matchCreateOpeningMacro,
  matchCreateStairsMacro,
  matchCreateWallMacro,
  matchPlaceFurnitureMacro,
  matchPlaceLightingMacro,
  matchRoomShellMacro,
} from './sketchup-primitive-macros'

export const SELECTION_PLACEHOLDER = '__SELECTION__'

/** Ordered intent ids — first match wins. Creates before edits; room before box/wall. */
export const SKETCHUP_MACRO_INTENT_PRIORITY = [
  'organize',
  'create_opening',
  'room_shell',
  'create_box',
  'create_wall',
  'create_stairs',
  'place_furniture',
  'place_lighting',
  'remove_opening_infills',
  'delete',
  'rename',
  'set_layer',
  'scale',
  'copy',
  'translate',
  'rotate',
  'material',
] as const

export type SketchUpMacroIntentId = (typeof SKETCHUP_MACRO_INTENT_PRIORITY)[number]

function su(tool: string): string {
  return encodeMcpToolName('sketchup-mcp-server', tool)
}

export function parseOffsetMm(text: string): number | null {
  const match = text.match(/(\d+(?:\.\d+)?)\s*(mm|毫米|cm|厘米|m|米)?/i)
  if (!match) {
    if (/一点|稍微|一点点/i.test(text)) return 100
    return null
  }
  const value = Number(match[1])
  if (!Number.isFinite(value)) return null
  const unit = (match[2] ?? 'cm').toLowerCase()
  if (unit === 'mm' || unit === '毫米') return value
  if (unit === 'm' || unit === '米') return value * 1000
  return value * 10 // cm default
}

export function resolveDelta(text: string): { x: number; y: number; z: number } | null {
  const amount = parseOffsetMm(text)
  if (amount == null) return null

  if (/左移|往左|向左|挪左/i.test(text)) return { x: -amount, y: 0, z: 0 }
  if (/右移|往右|向右|挪右/i.test(text)) return { x: amount, y: 0, z: 0 }
  if (/上移|往上|抬高|升高|抬升/i.test(text)) return { x: 0, y: 0, z: amount }
  if (/下移|往下|降低|下沉/i.test(text)) return { x: 0, y: 0, z: -amount }
  if (/前移|往前|向前/i.test(text)) return { x: 0, y: amount, z: 0 }
  if (/后移|往后|向后/i.test(text)) return { x: 0, y: -amount, z: 0 }
  if (/移动|挪|偏移|调整.*位置/i.test(text)) return { x: amount, y: 0, z: 0 }
  return null
}

function selectionStep(title: string): TaskPlanStep {
  return {
    kind: 'tool',
    title,
    description: '读取当前选中实体；请先在 SketchUp 中选中要改的对象。',
    tool: {
      toolName: su('get_selection_info'),
      argsJson: JSON.stringify({ limit: 20 }),
    },
  }
}

export type BranchEditMacroMatch = {
  intent: SketchUpMacroIntentId
  steps: TaskPlanStep[]
  summary: string
}

type MacroMatcher = (text: string) => BranchEditMacroMatch | null

function matchOrganize(text: string): BranchEditMacroMatch | null {
  if (!looksLikeSketchUpOrganizeOnly(text)) return null
  return {
    intent: 'organize',
    summary: '宏：按组件角色整理 Outliner 群组，并纠正已有群组归属',
    steps: [
      {
        kind: 'tool',
        title: '按类型创建群组',
        description:
          'organize_project_entities(by_category)：先拆开旧群组和残留文件夹，再按名称末段角色归类。过梁、窗台、门槛进入结构；家具进入家具群组。不改叶子名。归属不对时不保存为成功。',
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
    ],
  }
}

function matchRoomShell(text: string): BranchEditMacroMatch | null {
  if (looksLikeSketchUpOrganizeOnly(text)) return null
  const match = matchRoomShellMacro(text)
  return match
}

function matchCreateBox(text: string): BranchEditMacroMatch | null {
  if (looksLikeSketchUpOrganizeOnly(text) && !/立方体|create_box|正方体|长方体|盒子|cube|box/i.test(text)) {
    return null
  }
  return matchCreateBoxMacro(text)
}

function matchCreateWall(text: string): BranchEditMacroMatch | null {
  if (looksLikeSketchUpOrganizeOnly(text)) return null
  return matchCreateWallMacro(text)
}

function matchCreateOpening(text: string): BranchEditMacroMatch | null {
  if (looksLikeSketchUpOrganizeOnly(text)) return null
  return matchCreateOpeningMacro(text)
}

function matchCreateStairs(text: string): BranchEditMacroMatch | null {
  if (looksLikeSketchUpOrganizeOnly(text)) return null
  return matchCreateStairsMacro(text)
}

function matchPlaceFurniture(text: string): BranchEditMacroMatch | null {
  if (looksLikeSketchUpOrganizeOnly(text)) return null
  return matchPlaceFurnitureMacro(text)
}

function matchPlaceLighting(text: string): BranchEditMacroMatch | null {
  if (looksLikeSketchUpOrganizeOnly(text)) return null
  return matchPlaceLightingMacro(text)
}

/** 「删除门窗」「把所有窗户删掉」: leaves/infills go, wall openings stay. Named ones (门_001) use delete. */
function matchRemoveOpeningInfills(text: string): BranchEditMacroMatch | null {
  if (!/删除|删掉|删了|移除|去掉|拆掉|拆除/.test(text)) return null
  if (/选中|这个|[门窗]_?\d/.test(text)) return null
  // 「保留洞口」says the openings stay. 「删除洞口」asks to remove the openings themselves.
  const keepsOpenings = /保留洞口|洞口保留|留下洞口|洞口留下|保留门洞|门洞保留/.test(text)
  if (!keepsOpenings && /洞口|门洞/.test(text)) return null
  // Deleting the wall itself is a different edit. 「墙上的门窗」is still a door/window delete.
  if (/(?:删除|删掉|移除|拆掉|拆除)(?:所有|全部)?(?:的)?墙(?:体|段)?(?!上)/.test(text)) return null
  const types: string[] = []
  if (/门/.test(text)) types.push('door')
  if (/窗/.test(text)) types.push('window')
  if (types.length === 0) return null
  const label = types.length === 2 ? '门窗' : types[0] === 'door' ? '门' : '窗'
  const layers = types.map((type) => (type === 'door' ? 'Doors' : 'Windows'))
  const steps: TaskPlanStep[] = []
  for (const [index, layer] of layers.entries()) {
    const piece = types[index] === 'door' ? '门' : '窗'
    steps.push({
      kind: 'tool',
      title: `查找${piece}构件`,
      description: `查询 ${layer} 图层上的${piece}构件。`,
      tool: {
        toolName: su('query_entities'),
        argsJson: JSON.stringify({
          layer,
          recursive: true,
          include_components: true,
          limit: 2000,
        }),
      },
    })
    steps.push({
      kind: 'tool',
      title: `删除所有${piece}构件`,
      description: '删除门扇或窗构件。过梁、窗台、门槛和墙段留下，墙上洞口保留。',
      tool: {
        toolName: su('delete_entity'),
        argsJson: JSON.stringify({
          entity_ids: ['__RESOLVE__'],
          skip_opening_wall_pieces: true,
        }),
      },
    })
  }
  return {
    intent: 'remove_opening_infills',
    summary: `宏：删除所有${label}构件（墙上洞口保留）`,
    steps,
  }
}

const SKETCHUP_CATEGORY_TARGET_RE = /^(?:门窗|门和窗|窗和门|门|窗|窗户|墙|墙体|家具|洞口|所有|全部)$/

function matchDelete(text: string): BranchEditMacroMatch | null {
  const namedDelete =
    text.match(/^(?:把|将)?\s*[「"']?(.{1,24}?)[」"']?\s*(?:删除|删掉|移除)/) ??
    text.match(/(?:删除|删掉|移除)\s*[「"']?(.{1,24}?)[」"']?\s*$/)
  if (namedDelete) {
    const name = namedDelete[1]
      ?.trim()
      .replace(/^(?:(?:模型|场景|SketchUp)(?:中|里|内)?的?)?(?:所有|全部)?的?/i, '')
      .replace(/(?:都|全部|全都|统统)$/, '')
      .trim()
    // A category (all doors, every window…) is not one entity's name.
    if (name && SKETCHUP_CATEGORY_TARGET_RE.test(name)) return null
    if (name && !/选中|这个|对象|组件|实体/.test(name)) {
      return {
        intent: 'delete',
        summary: `宏：按名删除 ${name}`,
        steps: [
          {
            kind: 'tool',
            title: `按名定位：${name}`,
            tool: {
              toolName: su('resolve_entities'),
              argsJson: JSON.stringify({ name, limit: 20, include_components: true }),
            },
          },
          {
            kind: 'tool',
            title: `删除 ${name}`,
            tool: {
              toolName: su('delete_entity'),
              argsJson: JSON.stringify({ entity_ids: ['__RESOLVE__'] }),
            },
          },
        ],
      }
    }
  }
  if (!/删除选中|删掉选中|移除选中|delete\s*selection|删掉这个|删除这个/i.test(text)) {
    if (!/^(删除|删掉|remove|delete)\s*$/i.test(text.trim())) return null
  }
  return {
    intent: 'delete',
    summary: '宏：删除选中对象',
    steps: [
      selectionStep('读取选中对象'),
      {
        kind: 'tool',
        title: '删除选中对象',
        description: 'delete_entity；缺选中时失败并提示。',
        tool: {
          toolName: su('delete_entity'),
          argsJson: JSON.stringify({ entity_ids: [SELECTION_PLACEHOLDER] }),
        },
      },
    ],
  }
}

function matchRename(text: string): BranchEditMacroMatch | null {
  const named =
    text.match(/改名为\s*[「"']?([^」"'\n]+)[」"']?/) ??
    text.match(/重命名为\s*[「"']?([^」"'\n]+)[」"']?/) ??
    text.match(/rename\s+(?:to\s+)?[「"']?([^」"'\n]+)[」"']?/i)
  if (!named && !/改名|重命名|rename/i.test(text)) return null
  const name = named?.[1]?.trim()
  if (!name) return null
  return {
    intent: 'rename',
    summary: `宏：选中对象改名为 ${name}`,
    steps: [
      selectionStep('读取选中对象'),
      {
        kind: 'tool',
        title: '重命名选中对象',
        tool: {
          toolName: su('rename_entity'),
          argsJson: JSON.stringify({
            entity_ids: [SELECTION_PLACEHOLDER],
            name,
          }),
        },
      },
    ],
  }
}

function matchSetLayer(text: string): BranchEditMacroMatch | null {
  const named =
    text.match(/(?:放到|设到|设为|移到|改到)\s*[「"']?([^」"'\s]+)[」"']?\s*(?:层|图层|tag)/i) ??
    text.match(/(?:层|图层|tag)\s*[设为成到:]\s*[「"']?([^」"'\s]+)[」"']?/i)
  if (!named && !/设图层|改图层|换图层|set[_ ]?layer/i.test(text)) return null
  const layer = named?.[1]?.trim()
  if (!layer) return null
  return {
    intent: 'set_layer',
    summary: `宏：选中对象设图层 ${layer}`,
    steps: [
      selectionStep('读取选中对象'),
      {
        kind: 'tool',
        title: '设置选中对象图层',
        tool: {
          toolName: su('set_layer'),
          argsJson: JSON.stringify({
            entity_ids: [SELECTION_PLACEHOLDER],
            layer,
          }),
        },
      },
    ],
  }
}

function matchScale(text: string): BranchEditMacroMatch | null {
  const factorMatch =
    text.match(/(?:放大|缩小|缩放)\s*(?:到|为)?\s*(\d+(?:\.\d+)?)\s*(?:倍|x)?/i) ??
    text.match(/scale\s*(?:to\s*)?(\d+(?:\.\d+)?)/i)
  if (!factorMatch && !/放大|缩小|缩放|scale/i.test(text)) return null
  let scale = factorMatch ? Number(factorMatch[1]) : 1.2
  if (!Number.isFinite(scale) || scale <= 0) scale = 1.2
  if (/缩小/i.test(text) && !factorMatch) scale = 0.8
  return {
    intent: 'scale',
    summary: `宏：选中对象缩放 ×${scale}`,
    steps: [
      selectionStep('读取选中对象'),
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
            scale,
            use_selection_center: true,
          }),
        },
      },
    ],
  }
}

function matchCopy(text: string): BranchEditMacroMatch | null {
  if (!/复制|拷贝|copy/i.test(text)) return null
  const delta = resolveDelta(text) ?? { x: 500, y: 0, z: 0 }
  // Prefer explicit copy+direction phrasing; bare "复制" still works with default offset.
  if (!/复制|拷贝|copy/i.test(text)) return null
  return {
    intent: 'copy',
    summary: `宏：复制选中并偏移 (${delta.x},${delta.y},${delta.z}) mm`,
    steps: [
      selectionStep('读取选中对象'),
      {
        kind: 'tool',
        title: '复制并偏移选中对象',
        tool: {
          toolName: su('copy_entity'),
          argsJson: JSON.stringify({
            entity_ids: [SELECTION_PLACEHOLDER],
            delta_x: delta.x,
            delta_y: delta.y,
            delta_z: delta.z,
          }),
        },
      },
    ],
  }
}

/** Extract a named target before move verbs, e.g. 「主卧床左移 200mm」. */
export function extractNamedTarget(text: string): string | null {
  const match = text.match(
    /^(.{1,40}?)(?:左移|右移|上移|下移|前移|后移|移动|挪|偏移|旋转|放大|缩小|缩放|删除|改名为)/,
  )
  const raw = match?.[1]?.trim()
  if (!raw) return null
  if (/^(把|将|请|帮我|选中|这个|对象)/.test(raw) && raw.length < 3) return null
  // Drop leading 把/将
  const cleaned = raw.replace(/^(把|将)\s*/, '').trim()
  if (!cleaned || cleaned.length > 32) return null
  if (/选中|对象|组件|实体/.test(cleaned) && cleaned.length <= 4) return null
  return cleaned
}

function resolveThenMoveSteps(
  name: string,
  delta: { x: number; y: number; z: number },
): TaskPlanStep[] {
  return [
    {
      kind: 'tool',
      title: `按名定位：${name}`,
      description: 'resolve_entities → 后续步骤使用返回的 entity_ids（执行器可从输出注入）。',
      tool: {
        toolName: su('resolve_entities'),
        argsJson: JSON.stringify({ name, limit: 20, include_components: true }),
      },
    },
    {
      kind: 'tool',
      title: `平移 ${name}`,
      tool: {
        toolName: su('move_entity'),
        argsJson: JSON.stringify({
          entity_ids: ['__RESOLVE__'],
          delta_x: delta.x,
          delta_y: delta.y,
          delta_z: delta.z,
        }),
      },
    },
  ]
}

function matchTranslate(text: string): BranchEditMacroMatch | null {
  const delta = resolveDelta(text)
  if (!delta) return null
  // Avoid stealing copy intents that also contain 右移 etc.
  if (/复制|拷贝|copy/i.test(text)) return null
  const named = extractNamedTarget(text)
  if (named) {
    return {
      intent: 'translate',
      summary: `宏：${named} 平移 (${delta.x},${delta.y},${delta.z}) mm`,
      steps: resolveThenMoveSteps(named, delta),
    }
  }
  return {
    intent: 'translate',
    summary: `宏：选中对象平移 (${delta.x},${delta.y},${delta.z}) mm`,
    steps: [
      selectionStep('读取选中对象'),
      {
        kind: 'tool',
        title: '平移选中对象',
        description: '使用选中实体；缺选中时本步会失败并提示。',
        tool: {
          toolName: su('move_entity'),
          argsJson: JSON.stringify({
            entity_ids: [SELECTION_PLACEHOLDER],
            delta_x: delta.x,
            delta_y: delta.y,
            delta_z: delta.z,
          }),
        },
      },
    ],
  }
}

function matchRotate(text: string): BranchEditMacroMatch | null {
  const rotateMatch = text.match(/旋转\s*(-?\d+(?:\.\d+)?)\s*度?/)
  if (!rotateMatch && !/旋转|转一下/i.test(text)) return null
  const degrees = rotateMatch ? Number(rotateMatch[1]) : 90
  return {
    intent: 'rotate',
    summary: `宏：选中对象旋转 ${degrees}°`,
    steps: [
      selectionStep('读取选中对象'),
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
            axis: '+z',
            angle: degrees,
            use_selection_center: true,
          }),
        },
      },
    ],
  }
}

function matchMaterial(text: string): BranchEditMacroMatch | null {
  const materialMatch =
    text.match(/(?:换|改|换成|改成)?\s*材质\s*[为成:]?\s*[「"']?([^」"'\s]+)[」"']?/) ??
    text.match(/换(?:成|一下)?\s*[「"']?([^」"'\s]+)[」"']?\s*材质/)
  if (!materialMatch && !/换材质|改色|改材质|材质/i.test(text)) return null
  const material = materialMatch?.[1]?.trim() || 'Paint_White'
  const hex = /^#?[0-9a-fA-F]{6}$/.test(material)
    ? material.startsWith('#')
      ? material
      : `#${material}`
    : null
  return {
    intent: 'material',
    summary: `宏：选中对象应用材质 ${material}`,
    steps: [
      selectionStep('读取选中对象'),
      {
        kind: 'tool',
        title: '应用材质到选中对象',
        tool: {
          toolName: su('apply_material'),
          argsJson: JSON.stringify({
            entity_ids: [SELECTION_PLACEHOLDER],
            ...(hex ? { color: hex } : { material_id: material }),
          }),
        },
      },
    ],
  }
}

const MATCHERS: Record<SketchUpMacroIntentId, MacroMatcher> = {
  organize: matchOrganize,
  room_shell: matchRoomShell,
  create_box: matchCreateBox,
  create_wall: matchCreateWall,
  create_opening: matchCreateOpening,
  create_stairs: matchCreateStairs,
  place_furniture: matchPlaceFurniture,
  place_lighting: matchPlaceLighting,
  remove_opening_infills: matchRemoveOpeningInfills,
  delete: matchDelete,
  rename: matchRename,
  set_layer: matchSetLayer,
  scale: matchScale,
  copy: matchCopy,
  translate: matchTranslate,
  rotate: matchRotate,
  material: matchMaterial,
}

/**
 * Strip Toolman-injected prior/failure digests so macros see the user intent only.
 * Polluted goals like「…【前序分析摘要】…build_and_execute…」must not steal create_box.
 */
export function sketchUpMacroMatchText(userText: string): string {
  const raw = userText.trim()
  if (!raw) return raw
  const cut = raw.split(/【(?:前序分析摘要|已确认的建模路径)】/)[0]?.trim()
  return (cut && cut.length > 0 ? cut : raw).slice(0, 600)
}

/** Create-family macros must not swallow a drawing / import sentence. */
const SKETCHUP_DRAWING_SOURCE_RE = /平面图|户型|图纸|dwg|dxf|floor\s*plan/i

const SKETCHUP_CREATE_MACRO_INTENTS = new Set<SketchUpMacroIntentId>([
  'room_shell',
  'create_box',
  'create_wall',
  'create_opening',
  'create_stairs',
  'place_furniture',
  'place_lighting',
])

/** Macros are for one short command, not a multi-sentence modeling brief. */
const SKETCHUP_MACRO_MAX_CHARS = 120

export function sketchUpMacroSkipsCreate(text: string): boolean {
  return SKETCHUP_DRAWING_SOURCE_RE.test(text)
}

/**
 * Deterministic SketchUp branch edits (no planner LLM).
 * Relies on executor injecting entity_ids from get_selection_info via __SELECTION__.
 * Drawing-source sentences skip create macros (especially room_shell) so the planner
 * can follow the desktop skill: recognize → confirm → execute.
 */
export function tryMatchSketchUpBranchEditMacro(userText: string): BranchEditMacroMatch | null {
  const text = sketchUpMacroMatchText(userText)
  if (!text || text.length > SKETCHUP_MACRO_MAX_CHARS) return null

  // Several requests in one message: every one must match, or none run as a macro.
  const clauses = splitSketchUpMacroClauses(text)
  if (clauses.length > 1) {
    const matches = clauses.map(matchSingleSketchUpMacro)
    if (matches.some((match) => !match)) return null
    const matched = matches as BranchEditMacroMatch[]
    return {
      intent: matched[0].intent,
      summary: matched.map((match) => match.summary).join('；'),
      steps: matched.flatMap((match) => match.steps),
    }
  }
  return matchSingleSketchUpMacro(text)
}

/** 「1、删除门窗。2、按类型建群组」/ 分号 / 换行 → separate requests. */
export function splitSketchUpMacroClauses(text: string): string[] {
  return text
    .split(/(?:^|[\s。；;，,])(?:[(（]?\d{1,2}[)）]|\d{1,2}[、.．](?!\d))\s*|[\n。；;]+/)
    .map((clause) => clause.replace(/^[\s，,。；;]+|[\s，,。；;]+$/g, ''))
    .filter((clause) => clause.length > 0)
}

function matchSingleSketchUpMacro(text: string): BranchEditMacroMatch | null {
  const skipCreate = sketchUpMacroSkipsCreate(text)
  for (const intent of SKETCHUP_MACRO_INTENT_PRIORITY) {
    if (skipCreate && SKETCHUP_CREATE_MACRO_INTENTS.has(intent)) continue
    const match = MATCHERS[intent](text)
    if (match) return match
  }
  return null
}

export function listSketchUpMacroIntentIds(): SketchUpMacroIntentId[] {
  return [...SKETCHUP_MACRO_INTENT_PRIORITY]
}
