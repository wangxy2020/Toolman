/** Finish records and scene classification for the material stage. */

export interface FinishSpec {
  name: string
  material_id: string
  color: string
}

export interface FinishRecord {
  walls?: FinishSpec
  floors?: FinishSpec
  ceilings?: FinishSpec
  furniture?: FinishSpec
  style?: string
  applied?: Record<string, unknown>
}

export type FinishSurface = 'walls' | 'floors' | 'ceilings' | 'furniture'

const STYLE_FINISHES: Record<string, FinishRecord> = {
  japandi_cream: {
    style: 'japandi_cream',
    walls: { name: '奶油墙', material_id: 'japandi_wall_cream', color: '#F5F0E8' },
    floors: { name: '橡木地板', material_id: 'japandi_wood_oak', color: '#C4A77D' },
  },
  modern_industrial: {
    style: 'modern_industrial',
    walls: { name: '混凝土墙', material_id: 'industrial_concrete', color: '#B8B5B0' },
    furniture: { name: '黑色金属', material_id: 'industrial_metal_black', color: '#2A2A2A' },
  },
  scandinavian: {
    style: 'scandinavian',
    walls: { name: '白墙', material_id: 'scandi_wall_white', color: '#FAFAFA' },
    floors: { name: '浅木地板', material_id: 'scandi_floor_light_wood', color: '#E8DCC8' },
    furniture: { name: '橡木家具', material_id: 'scandi_wood_oak', color: '#D4B896' },
  },
  mediterranean: {
    style: 'mediterranean',
    walls: { name: '陶土墙', material_id: 'mediterr_wall_terracotta', color: '#D4A574' },
    floors: { name: '陶土地砖', material_id: 'mediterr_floor_tile', color: '#C17F59' },
  },
  bohemian: {
    style: 'bohemian',
    walls: { name: '奶油墙', material_id: 'boho_wall_cream', color: '#F5E6D3' },
    floors: { name: '陶土地板', material_id: 'boho_floor_terracotta', color: '#C67B5C' },
  },
  contemporary_minimalist: {
    style: 'contemporary_minimalist',
    walls: { name: '白墙', material_id: 'minimal_wall_pure_white', color: '#F5F5F5' },
    floors: { name: '混凝土地面', material_id: 'minimal_floor_concrete', color: '#9E9E9E' },
  },
}

const STYLE_WORDS: Array<[RegExp, string]> = [
  [/北欧|斯堪的纳维亚|scandinavian/i, 'scandinavian'],
  [/日式|侘寂|japandi/i, 'japandi_cream'],
  [/工业风|modern industrial/i, 'modern_industrial'],
  [/地中海|mediterranean/i, 'mediterranean'],
  [/波西米亚|bohemian/i, 'bohemian'],
  [/极简|contemporary/i, 'contemporary_minimalist'],
]

function spec(name: string, materialId: string, color: string): FinishSpec {
  return { name, material_id: materialId, color }
}

/** Read explicit finish words. Unmentioned surfaces stay unset. */
export function parseFinishesFromText(text: string): FinishRecord | null {
  const record: FinishRecord = {}
  for (const [pattern, style] of STYLE_WORDS) {
    if (pattern.test(text)) {
      Object.assign(record, STYLE_FINISHES[style])
      break
    }
  }
  if (/白墙|墙面白色|白色墙|墙刷白/.test(text)) record.walls = spec('白墙', 'wall_white', '#F7F7F5')
  if (/原木地板|木地板|橡木地板/.test(text)) record.floors = spec('原木地板', 'floor_oak', '#C4A77D')
  if (/灰色地砖|水泥地面|混凝土地面/.test(text)) record.floors = spec('灰色地面', 'floor_concrete', '#9E9E9E')
  if (/白色吊顶|白顶|天花白色/.test(text)) record.ceilings = spec('白顶', 'ceiling_white', '#FAFAFA')
  return finishSurfaces(record).length > 0 || record.style ? record : null
}

export function finishSurfaces(record: FinishRecord | null | undefined): FinishSurface[] {
  if (!record) return []
  return (['walls', 'floors', 'ceilings', 'furniture'] as FinishSurface[]).filter((surface) => record[surface])
}

export function readFinishRecord(value: unknown): FinishRecord | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const raw = value as FinishRecord
  return finishSurfaces(raw).length > 0 || raw.style ? raw : null
}

export function classifyFinishEntity(entity: Record<string, unknown>): FinishSurface | null {
  const layer = String(entity.layer ?? '')
  const name = String(entity.name ?? '')
  if (entity.toolman_wall_id || layer === 'Walls' || name.startsWith('墙_')) return 'walls'
  if (entity.toolman_floor_id || layer === 'Floors' || name.startsWith('地面_')) return 'floors'
  if (entity.toolman_ceiling_id || layer === 'Ceilings' || name.startsWith('吊顶_')) return 'ceilings'
  if (layer === 'Furniture' || layer === 'Lighting') return layer === 'Furniture' ? 'furniture' : null
  return null
}

export function materialMatches(entity: Record<string, unknown>, finish: FinishSpec): boolean {
  const material = String(entity.material ?? entity.material_name ?? '')
  const color = String(entity.material_color ?? '').toUpperCase()
  return material === finish.material_id || material === finish.name || color === finish.color.toUpperCase()
}
