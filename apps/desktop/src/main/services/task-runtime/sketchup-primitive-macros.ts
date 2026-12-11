import type { TaskPlanStep } from '@toolman/shared'

import { encodeMcpToolName } from '../mcp-tool-utils'

/** Keep in sync with branch-edit-macros SELECTION_PLACEHOLDER. */
const SELECTION_PLACEHOLDER = '__SELECTION__'

function su(tool: string): string {
  return encodeMcpToolName('sketchup-mcp-server', tool)
}

/** Parse mm from a captured number + optional unit (default mm for create dims). */
export function parseDimTokenMm(
  value: string,
  unit?: string | null,
  defaultUnit: 'mm' | 'cm' = 'mm',
): number | null {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return null
  const u = (unit ?? defaultUnit).toLowerCase()
  if (u === 'mm' || u === '毫米') return n
  if (u === 'm' || u === '米') return n * 1000
  if (u === 'cm' || u === '厘米') return n * 10
  return defaultUnit === 'mm' ? n : n * 10
}

function parseOffsetMm(text: string): number | null {
  const match = text.match(/(\d+(?:\.\d+)?)\s*(mm|毫米|cm|厘米|m|米)?/i)
  if (!match) return null
  return parseDimTokenMm(match[1]!, match[2], 'cm')
}

function sceneCheckStep(): TaskPlanStep {
  return {
    kind: 'tool',
    title: '场景验收',
    tool: {
      toolName: su('get_scene_info'),
      argsJson: '{}',
    },
  }
}

/** Outliner folders by type/name (walls → 结构, door/window → 门窗). */
function organizeByCategoryStep(): TaskPlanStep {
  return {
    kind: 'tool',
    title: '按类型/名称整理 Outliner',
    description:
      'organize_project_entities(by_category)：按墙/门/窗类型与名称建群组，不改叶子名。',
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
  }
}

function selectionStep(title = '读取选中对象'): TaskPlanStep {
  return {
    kind: 'tool',
    title,
    description: '读取当前选中实体；开门/开窗时请先选中目标墙。',
    tool: {
      toolName: su('get_selection_info'),
      argsJson: JSON.stringify({ limit: 20 }),
    },
  }
}

export type BoxDimsMm = { width: number; depth: number; height: number }

/**
 * When only one side of `5*5m` / `5m×5` carries a unit, inherit that unit for
 * bare numbers in the same product expression (avoid 5mm × 5000mm).
 */
function inheritProductUnits(
  ...parts: Array<{ value: string; unit?: string | null }>
): Array<{ value: string; unit: string | null }> {
  const shared =
    [...parts].reverse().find((part) => part.unit)?.unit ??
    parts.find((part) => part.unit)?.unit ??
    null
  return parts.map((part) => ({
    value: part.value,
    unit: part.unit || shared,
  }))
}

/** Cube edge or W×D×H / 长宽高 for boxes and rooms. */
export function parseBoxOrRoomDimsMm(text: string, fallbackCube = 1000): BoxDimsMm {
  const triple =
    text.match(
      /(\d+(?:\.\d+)?)\s*(mm|毫米|cm|厘米|m|米)?\s*[x×*]+\s*(\d+(?:\.\d+)?)\s*(mm|毫米|cm|厘米|m|米)?\s*[x×*]+\s*(\d+(?:\.\d+)?)\s*(mm|毫米|cm|厘米|m|米)?/i,
    ) ??
    text.match(
      /长\s*(\d+(?:\.\d+)?)\s*(mm|毫米|cm|厘米|m|米)?\s*[,，]?\s*宽\s*(\d+(?:\.\d+)?)\s*(mm|毫米|cm|厘米|m|米)?\s*[,，]?\s*高\s*(\d+(?:\.\d+)?)\s*(mm|毫米|cm|厘米|m|米)?/i,
    ) ??
    text.match(
      /宽\s*(\d+(?:\.\d+)?)\s*(mm|毫米|cm|厘米|m|米)?\s*[,，]?\s*(?:深|进深)\s*(\d+(?:\.\d+)?)\s*(mm|毫米|cm|厘米|m|米)?\s*[,，]?\s*高\s*(\d+(?:\.\d+)?)\s*(mm|毫米|cm|厘米|m|米)?/i,
    )
  if (triple) {
    const [wPart, dPart, hPart] = inheritProductUnits(
      { value: triple[1]!, unit: triple[2] },
      { value: triple[3]!, unit: triple[4] },
      { value: triple[5]!, unit: triple[6] },
    )
    const w = parseDimTokenMm(wPart!.value, wPart!.unit, 'mm')
    const d = parseDimTokenMm(dPart!.value, dPart!.unit, 'mm')
    const h = parseDimTokenMm(hPart!.value, hPart!.unit, 'mm')
    if (w && d && h) return { width: w, depth: d, height: h }
  }

  const pair = text.match(
    /(\d+(?:\.\d+)?)\s*(mm|毫米|cm|厘米|m|米)?\s*[x×*]+\s*(\d+(?:\.\d+)?)\s*(mm|毫米|cm|厘米|m|米)?/i,
  )
  if (pair) {
    const [wPart, dPart] = inheritProductUnits(
      { value: pair[1]!, unit: pair[2] },
      { value: pair[3]!, unit: pair[4] },
    )
    const w = parseDimTokenMm(wPart!.value, wPart!.unit, 'mm')
    const d = parseDimTokenMm(dPart!.value, dPart!.unit, 'mm')
    if (w && d) {
      const heightMatch = text.match(/(?:高|层高|净高)\s*[为成:]?\s*(\d+(?:\.\d+)?)\s*(mm|毫米|cm|厘米|m|米)?/i)
      const h = heightMatch
        ? parseDimTokenMm(heightMatch[1]!, heightMatch[2], 'mm')
        : 3000
      return { width: w, depth: d, height: h ?? 3000 }
    }
  }

  const edge =
    text.match(/(?:边长|连长|棱长)\s*[为成:]?\s*(\d+(?:\.\d+)?)\s*(mm|毫米|cm|厘米|m|米)?/i) ??
    text.match(
      /(?:立方体|正方体|盒子|长方体|box|cube)\s*(?:边长|尺寸)?\s*[为成:]?\s*(\d+(?:\.\d+)?)\s*(mm|毫米|cm|厘米|m|米)?/i,
    ) ??
    text.match(/create_box[^\d]*(\d+(?:\.\d+)?)\s*(mm|毫米|cm|厘米|m|米)?/i)
  if (edge) {
    const size = parseDimTokenMm(edge[1]!, edge[2], 'mm')
    if (size) return { width: size, depth: size, height: size }
  }

  if (/立方体|正方体|create_box|cube\b/i.test(text)) {
    const any = parseOffsetMm(text)
    if (any != null && any > 0) return { width: any, depth: any, height: any }
  }

  return { width: fallbackCube, depth: fallbackCube, height: fallbackCube }
}

export function wantsRoomShell(text: string): boolean {
  // Floorplan / drawing sentences belong to the planner, not a rectangular shell.
  if (/平面图|户型|图纸|dwg|dxf|floor\s*plan/i.test(text)) return false
  // Never steal cube/box intents — even if a polluted goal mentions room tools.
  if (/立方体|正方体|create_box|\bcube\b|长方体|盒子/i.test(text) && !/房间|空间|四面墙/.test(text)) {
    return false
  }
  // 「在…南墙上开洞/门/窗」is an opening on an existing room, not a new shell.
  if (
    /(?:南|北|东|西)墙/.test(text) &&
    /开洞|开门|开窗|门洞|窗洞|create_door|create_window/i.test(text)
  ) {
    return false
  }
  if (/在.{0,12}墙上.{0,8}(?:开洞|开门|开窗|加门|加窗)/.test(text)) return false
  // Require real room language. Do NOT treat a bare tool name in prior/failure
  // text (build_and_execute_…) as room intent.
  return (
    /(?:建|创建|搭|画|生成).{0,12}(?:矩形)?(?:房间|空间|空壳)|整房|四面墙|矩形房|create_rectangular_room/i.test(
      text,
    ) ||
    (/(?:房间|空间)/.test(text) && /\d/.test(text) && /[x×*]|宽|深|长|高/.test(text)) ||
    (/(?:房间|空间)/.test(text) && /墙/.test(text) && /(?:门|窗)/.test(text)) ||
    (/build_and_execute_rectangular_space|set_project_space/i.test(text) &&
      /房间|空间|四面墙|空壳/i.test(text))
  )
}

/** Room utterance that also asks for door and/or window openings. */
export function roomShellOpenings(text: string): { door: boolean; window: boolean } {
  // Standalone「在选中墙上开门」is create_opening, not room shell.
  if (!wantsRoomShell(text)) return { door: false, window: false }
  const door =
    /(?:门|door)/i.test(text) &&
    !/门把手|把手|门洞高度|门窗高度/i.test(text)
  const window = /(?:窗|window)/i.test(text) && !/窗口高度|门窗高度/i.test(text)
  return { door, window }
}

export function wantsCreateBox(text: string): boolean {
  if (wantsRoomShell(text)) return false
  return (
    /立方体|正方体|长方体|盒子|create_box|\bcube\b|\bbox\b|画一个方|建一个方|创建一个方|建个方|画个方|画个盒子|建个盒子/i.test(
      text,
    ) || (/create_box/i.test(text) && /边长|\d/.test(text))
  )
}

export function wantsCreateWall(text: string): boolean {
  if (wantsRoomShell(text)) return false
  // 「南墙上开洞」is an opening, not create_wall (「创建…墙」substring false positive).
  if (/开洞|开门|开窗|门洞|窗洞|create_door|create_window/i.test(text)) return false
  return /(?:建|加|画|创建|搭).{0,10}(?:一面|一道|一堵)?墙|create_wall|加墙|建墙|画墙/i.test(text)
}

export function wantsCreateDoor(text: string): boolean {
  // Avoid 「建模…门洞」「门窗高度」false positives from floorplan goals.
  if (
    /平面图|户型|导入|dwg|dxf|门窗高度|净高/i.test(text) &&
    !/(?:开|加|装)(?:一扇)?门|创建门|create_door|开洞/i.test(text)
  ) {
    return false
  }
  // 「开洞」= door-sized opening unless the utterance clearly asks for a window.
  if (/开洞|门洞/.test(text) && !/窗/.test(text)) return true
  return (
    /(?:开|加|装)(?:一扇)?门|创建门|create_door|加扇门|在选中墙上.{0,6}门/i.test(text) &&
    !/门把手|把手/i.test(text)
  )
}

export function wantsCreateWindow(text: string): boolean {
  if (/平面图|户型|导入|dwg|dxf|窗口高度|门窗高度|净高/i.test(text) && !/(?:开|加|装)(?:一扇)?窗|创建窗|create_window/i.test(text)) {
    return false
  }
  return /(?:开|加|装)(?:一扇)?窗|创建窗|create_window|加扇窗|在选中墙上.{0,6}窗|窗洞/i.test(text)
}

/** Named wall side in room utterances: 南墙 / south wall → living_room_south. */
export function parseWallSideHint(
  text: string,
): 'south' | 'north' | 'east' | 'west' | null {
  if (/南墙|(?:^|[^a-z])south(?:\s*wall)?/i.test(text)) return 'south'
  if (/北墙|(?:^|[^a-z])north(?:\s*wall)?/i.test(text)) return 'north'
  if (/东墙|(?:^|[^a-z])east(?:\s*wall)?/i.test(text)) return 'east'
  if (/西墙|(?:^|[^a-z])west(?:\s*wall)?/i.test(text)) return 'west'
  return null
}

export function wantsCreateStairs(text: string): boolean {
  return /(?:建|加|创建|搭).{0,8}楼梯|create_stairs|台阶/i.test(text)
}

const FURNITURE_TERMS =
  '床|沙发|茶几|餐桌|桌子|书桌|椅子|衣柜|书柜|电视柜|马桶|洗手盆|浴缸|淋浴|冰箱|洗衣机|空调|盆栽|地毯|窗帘'

export function extractFurnitureQuery(text: string): string | null {
  const named =
    text.match(
      new RegExp(`(?:放|放置|摆|加|创建|建).{0,6}(?:一[张个把台件])?\\s*[「"']?(${FURNITURE_TERMS}[^\\s」"']{0,12})`, 'i'),
    ) ?? text.match(new RegExp(`(${FURNITURE_TERMS})`, 'i'))
  const raw = named?.[1]?.trim()
  if (!raw) return null
  return raw.replace(/[。.!！?？]$/, '').slice(0, 24)
}

export function wantsPlaceFurniture(text: string): boolean {
  if (wantsCreateBox(text) || wantsCreateWall(text) || wantsRoomShell(text)) return false
  if (/(?:左移|右移|上移|下移|旋转|缩放|改名|材质)/.test(text)) return false
  return (
    /place_component|放置组件/i.test(text) ||
    (/(?:放|放置|摆|加).{0,8}(?:一[张个把台件])?/.test(text) &&
      new RegExp(FURNITURE_TERMS, 'i').test(text)) ||
    (/创建|建/.test(text) && new RegExp(`(?:一张|一个)?(?:${FURNITURE_TERMS})`, 'i').test(text))
  )
}

export function wantsPlaceLighting(text: string): boolean {
  return /(?:放|加|装|创建).{0,8}(?:灯|吊灯|筒灯|射灯|台灯|落地灯)|place_lighting/i.test(text)
}

export function matchRoomShellMacro(text: string): {
  intent: 'room_shell'
  summary: string
  steps: TaskPlanStep[]
} | null {
  if (!wantsRoomShell(text)) return null
  const dims = parseBoxOrRoomDimsMm(text, 4000)
  // Room pair fallback: if only one number, treat as width=depth default 4000×5000×3000
  let { width, depth, height } = dims
  if (width === depth && height === width && width === 4000) {
    // parseBoxOrRoomDimsMm fell back to cube — use conventional room defaults when no dims
    if (!/\d/.test(text)) {
      width = 4000
      depth = 5000
      height = 3000
    }
  }
  if (!/\d/.test(text)) {
    width = 4000
    depth = 5000
    height = 3000
  } else if (width === depth && height === width) {
    // Single edge parsed as cube — for rooms prefer W×D with height 3000
    const single = width
    width = single
    depth = Math.round(single * 1.25)
    height = 3000
  }

  const openings = roomShellOpenings(text)
  const openingLabel = [
    openings.door ? '门' : null,
    openings.window ? '窗' : null,
  ]
    .filter(Boolean)
    .join('+')
  const thicknessMatch = text.match(
    /(?:厚|墙厚|厚度)\s*[为成:]?\s*(\d+(?:\.\d+)?)\s*(mm|毫米|cm|厘米|m|米)?/i,
  )
  const wallThickness =
    (thicknessMatch
      ? parseDimTokenMm(thicknessMatch[1]!, thicknessMatch[2], 'mm')
      : null) ?? 120

  // Door/window in the same utterance → create_rectangular_room (batch walls + openings).
  // Plain shell → design_model rectangular space pipeline.
  if (openings.door || openings.window) {
    return {
      intent: 'room_shell',
      summary: `宏：矩形房间 ${width}×${depth}×${height}mm（含${openingLabel}）`,
      steps: [
        {
          kind: 'tool',
          title: `创建 ${width}×${depth}×${height}mm 房间（墙+${openingLabel}）`,
          description:
            'create_rectangular_room：四面墙；南墙门 / 北墙窗（不是 create_box，也不是仅选中墙开门）。',
          tool: {
            toolName: su('create_rectangular_room'),
            argsJson: JSON.stringify({
              origin_x: 0,
              origin_y: 0,
              origin_z: 0,
              width,
              depth,
              height,
              thickness: wallThickness,
              name: 'Room',
              alignment: 'inner',
              include_door: openings.door,
              include_window: openings.window,
            }),
          },
        },
        organizeByCategoryStep(),
        sceneCheckStep(),
      ],
    }
  }

  return {
    intent: 'room_shell',
    summary: `宏：矩形房间 ${width}×${depth}×${height}mm`,
    steps: [
      {
        kind: 'tool',
        title: `创建 ${width}×${depth}×${height}mm 矩形房间`,
        description:
          'build_and_execute_rectangular_space（仅该房间壳；不灌入 source_interpretation 整户墙）。',
        tool: {
          toolName: su('build_and_execute_rectangular_space'),
          argsJson: JSON.stringify({
            project_path: '.',
            width,
            depth,
            height,
            wall_thickness: wallThickness,
            space_id: 'living_room',
            space_type: 'living_room',
            clean_before_execute: true,
          }),
        },
      },
      organizeByCategoryStep(),
      sceneCheckStep(),
    ],
  }
}

export function matchCreateBoxMacro(text: string): {
  intent: 'create_box'
  summary: string
  steps: TaskPlanStep[]
} | null {
  if (!wantsCreateBox(text)) return null
  const dims = parseBoxOrRoomDimsMm(text, 1000)
  const label =
    dims.width === dims.depth && dims.depth === dims.height
      ? `边长 ${dims.width}mm`
      : `${dims.width}×${dims.depth}×${dims.height}mm`
  return {
    intent: 'create_box',
    summary: `宏：create_box ${label}`,
    steps: [
      {
        kind: 'tool',
        title: `创建盒子 ${label}`,
        description: 'create_box（不是 build_and_execute_rectangular_space 房间壳）。',
        tool: {
          toolName: su('create_box'),
          argsJson: JSON.stringify({
            corner_x: 0,
            corner_y: 0,
            corner_z: 0,
            width: dims.width,
            depth: dims.depth,
            height: dims.height,
          }),
        },
      },
      sceneCheckStep(),
    ],
  }
}

export function matchCreateWallMacro(text: string): {
  intent: 'create_wall'
  summary: string
  steps: TaskPlanStep[]
} | null {
  if (!wantsCreateWall(text)) return null
  const lengthMatch =
    text.match(/(?:长|长度|墙长)\s*[为成:]?\s*(\d+(?:\.\d+)?)\s*(mm|毫米|cm|厘米|m|米)?/i) ??
    text.match(/(\d+(?:\.\d+)?)\s*(mm|毫米|cm|厘米|m|米)?/)
  const length = (lengthMatch ? parseDimTokenMm(lengthMatch[1]!, lengthMatch[2], 'mm') : null) ?? 4000
  const heightMatch = text.match(/(?:高|墙高|层高)\s*[为成:]?\s*(\d+(?:\.\d+)?)\s*(mm|毫米|cm|厘米|m|米)?/i)
  const height = (heightMatch ? parseDimTokenMm(heightMatch[1]!, heightMatch[2], 'mm') : null) ?? 2400
  const thicknessMatch = text.match(/(?:厚|墙厚|厚度)\s*[为成:]?\s*(\d+(?:\.\d+)?)\s*(mm|毫米|cm|厘米|m|米)?/i)
  const thickness =
    (thicknessMatch ? parseDimTokenMm(thicknessMatch[1]!, thicknessMatch[2], 'mm') : null) ?? 120
  const nameMatch = text.match(/(?:名叫|命名为|名称|name)\s*[「"']?([^」"'\s]+)[」"']?/i)
  const name = nameMatch?.[1]?.trim() || 'Wall'
  return {
    intent: 'create_wall',
    summary: `宏：create_wall 长 ${length}mm 高 ${height}mm`,
    steps: [
      {
        kind: 'tool',
        title: `创建墙 ${length}×${height}×${thickness}mm`,
        description: 'create_wall（单墙；不是整房 build_and_execute_rectangular_space）。',
        tool: {
          toolName: su('create_wall'),
          argsJson: JSON.stringify({
            start_x: 0,
            start_y: 0,
            start_z: 0,
            end_x: length,
            end_y: 0,
            end_z: 0,
            height,
            thickness,
            alignment: 'center',
            name,
          }),
        },
      },
      sceneCheckStep(),
    ],
  }
}

function openingOnSelectionSteps(
  kind: 'door' | 'window',
  args: Record<string, unknown>,
  summary: string,
): { intent: 'create_opening'; summary: string; steps: TaskPlanStep[] } {
  const tool = kind === 'door' ? 'create_door' : 'create_window'
  return {
    intent: 'create_opening',
    summary,
    steps: [
      selectionStep(kind === 'door' ? '读取选中墙（开门）' : '读取选中墙（开窗）'),
      {
        kind: 'tool',
        title: kind === 'door' ? '在选中墙上创建门' : '在选中墙上创建窗',
        description: `${tool}；wall_id 取选中墙。`,
        tool: {
          toolName: su(tool),
          argsJson: JSON.stringify({
            wall_id: SELECTION_PLACEHOLDER,
            ...args,
          }),
        },
      },
      sceneCheckStep(),
    ],
  }
}

const RESOLVE_PLACEHOLDER = '__RESOLVE__'

function openingOnNamedWallSteps(
  kind: 'door' | 'window',
  side: 'south' | 'north' | 'east' | 'west',
  args: Record<string, unknown>,
  summary: string,
): { intent: 'create_opening'; summary: string; steps: TaskPlanStep[] } {
  const tool = kind === 'door' ? 'create_door' : 'create_window'
  const sideLabel =
    side === 'south' ? '南' : side === 'north' ? '北' : side === 'east' ? '东' : '西'
  const resolveName = `living_room_${side}`
  return {
    intent: 'create_opening',
    summary,
    steps: [
      {
        kind: 'tool',
        title: `定位${sideLabel}墙`,
        description: `resolve_entities(name=${resolveName})；矩形房间壳墙 id。`,
        tool: {
          toolName: su('resolve_entities'),
          argsJson: JSON.stringify({
            name: resolveName,
            limit: 5,
            include_components: true,
          }),
        },
      },
      {
        kind: 'tool',
        title: kind === 'door' ? `在${sideLabel}墙上开门/洞` : `在${sideLabel}墙上开窗`,
        description: `${tool}；wall_id 取上一步 resolve。`,
        tool: {
          toolName: su(tool),
          argsJson: JSON.stringify({
            wall_id: RESOLVE_PLACEHOLDER,
            ...args,
          }),
        },
      },
      sceneCheckStep(),
    ],
  }
}

export function matchCreateOpeningMacro(text: string): {
  intent: 'create_opening'
  summary: string
  steps: TaskPlanStep[]
} | null {
  // Whole-room「墙+门+窗」is room_shell with create_rectangular_room openings.
  if (wantsRoomShell(text)) return null
  const door = wantsCreateDoor(text)
  const window = wantsCreateWindow(text)
  if (!door && !window) return null
  // Prefer door if both mentioned loosely; if 窗 clearly dominant use window.
  const widthMatch = text.match(/宽\s*[为成:]?\s*(\d+(?:\.\d+)?)\s*(mm|毫米|cm|厘米|m|米)?/i)
  const heightMatch = text.match(/高\s*[为成:]?\s*(\d+(?:\.\d+)?)\s*(mm|毫米|cm|厘米|m|米)?/i)
  const side = parseWallSideHint(text)
  const useWindow = Boolean(window && (!door || (/窗/.test(text) && !/门|开洞|门洞/.test(text))))
  if (useWindow) {
    const width = (widthMatch ? parseDimTokenMm(widthMatch[1]!, widthMatch[2], 'mm') : null) ?? 1200
    const height = (heightMatch ? parseDimTokenMm(heightMatch[1]!, heightMatch[2], 'mm') : null) ?? 1000
    const args = { position_x: 1000, position_y: 0, width, height, sill_height: 900 }
    if (side) {
      return openingOnNamedWallSteps(
        'window',
        side,
        args,
        `宏：create_window ${width}×${height}mm（${side} 墙）`,
      )
    }
    return openingOnSelectionSteps(
      'window',
      args,
      `宏：create_window ${width}×${height}mm（选中墙）`,
    )
  }
  const width = (widthMatch ? parseDimTokenMm(widthMatch[1]!, widthMatch[2], 'mm') : null) ?? 900
  const height = (heightMatch ? parseDimTokenMm(heightMatch[1]!, heightMatch[2], 'mm') : null) ?? 2100
  const args = { position_x: 1000, position_y: 0, width, height, swing_direction: 'left' }
  if (side) {
    return openingOnNamedWallSteps(
      'door',
      side,
      args,
      `宏：create_door ${width}×${height}mm（${side} 墙）`,
    )
  }
  return openingOnSelectionSteps(
    'door',
    args,
    `宏：create_door ${width}×${height}mm（选中墙）`,
  )
}

export function matchCreateStairsMacro(text: string): {
  intent: 'create_stairs'
  summary: string
  steps: TaskPlanStep[]
} | null {
  if (!wantsCreateStairs(text)) return null
  const riseMatch = text.match(/(?:高|升高|层高)\s*[为成:]?\s*(\d+(?:\.\d+)?)\s*(mm|毫米|cm|厘米|m|米)?/i)
  const runMatch = text.match(/(?:长|进深|水平)\s*[为成:]?\s*(\d+(?:\.\d+)?)\s*(mm|毫米|cm|厘米|m|米)?/i)
  const widthMatch = text.match(/(?:宽|梯宽)\s*[为成:]?\s*(\d+(?:\.\d+)?)\s*(mm|毫米|cm|厘米|m|米)?/i)
  const rise = (riseMatch ? parseDimTokenMm(riseMatch[1]!, riseMatch[2], 'mm') : null) ?? 3000
  const run = (runMatch ? parseDimTokenMm(runMatch[1]!, runMatch[2], 'mm') : null) ?? 3000
  const width = (widthMatch ? parseDimTokenMm(widthMatch[1]!, widthMatch[2], 'mm') : null) ?? 1000
  return {
    intent: 'create_stairs',
    summary: `宏：create_stairs 升高 ${rise}mm`,
    steps: [
      {
        kind: 'tool',
        title: `创建楼梯 升 ${rise}mm`,
        tool: {
          toolName: su('create_stairs'),
          argsJson: JSON.stringify({
            start_x: 0,
            start_y: 0,
            start_z: 0,
            end_x: run,
            end_y: 0,
            end_z: rise,
            width,
          }),
        },
      },
      sceneCheckStep(),
    ],
  }
}

export function matchPlaceFurnitureMacro(text: string): {
  intent: 'place_furniture'
  summary: string
  steps: TaskPlanStep[]
} | null {
  if (!wantsPlaceFurniture(text)) return null
  const query = extractFurnitureQuery(text) ?? '家具'
  return {
    intent: 'place_furniture',
    summary: `宏：place_component「${query}」`,
    steps: [
      {
        kind: 'tool',
        title: `检索组件：${query}`,
        description: 'search_components 再放置；避免误走房间壳/导入。',
        tool: {
          toolName: su('search_components'),
          argsJson: JSON.stringify({ query, limit: 5, project_path: '.' }),
        },
      },
      {
        kind: 'tool',
        title: `放置组件：${query}`,
        tool: {
          toolName: su('place_component'),
          argsJson: JSON.stringify({
            component_name: query,
            position_x: 0,
            position_y: 0,
            position_z: 0,
            rotation: 0,
            scale: 1,
          }),
        },
      },
      sceneCheckStep(),
    ],
  }
}

export function matchPlaceLightingMacro(text: string): {
  intent: 'place_lighting'
  summary: string
  steps: TaskPlanStep[]
} | null {
  if (!wantsPlaceLighting(text)) return null
  let lighting_type = 'chandelier'
  if (/射灯|筒灯|spotlight/i.test(text)) lighting_type = 'spotlight'
  else if (/落地灯|floor/i.test(text)) lighting_type = 'floor_lamp'
  else if (/台灯/i.test(text)) lighting_type = 'floor_lamp'
  return {
    intent: 'place_lighting',
    summary: `宏：place_lighting ${lighting_type}`,
    steps: [
      {
        kind: 'tool',
        title: `放置灯具：${lighting_type}`,
        tool: {
          toolName: su('place_lighting'),
          argsJson: JSON.stringify({
            lighting_type,
            position_x: 2000,
            position_y: 2000,
            position_z: 0,
            ceiling_height: 2400,
            mount_height: 2000,
            rotation: 0,
          }),
        },
      },
      sceneCheckStep(),
    ],
  }
}

/** True when goal is a deterministic create/place intent (not incremental edit). */
export function looksLikeSketchUpPrimitiveCreate(text: string): boolean {
  const t = text.trim()
  if (!t) return false
  return (
    wantsCreateBox(t) ||
    wantsCreateWall(t) ||
    wantsCreateDoor(t) ||
    wantsCreateWindow(t) ||
    wantsCreateStairs(t) ||
    wantsPlaceFurniture(t) ||
    wantsPlaceLighting(t) ||
    wantsRoomShell(t)
  )
}
