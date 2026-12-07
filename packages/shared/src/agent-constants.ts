export const BUILTIN_SKILLS = [
  {
    id: 'find-skills',
    name: 'Find Skills',
    description:
      '当用户询问「怎么做 X」「有没有能做 X 的技能」或想扩展智能体能力时，帮助发现并安装合适的技能。',
    builtin: true,
  },
  {
    id: 'skill-creator',
    name: 'Skill Creator',
    description:
      '创建新技能、修改并改进现有技能。适用于用户想从零编写技能、编辑或更新已有技能的场景。',
    builtin: true,
  },
  {
    id: 'sketchup',
    name: 'SketchUp',
    description:
      '在 SketchUp 中用自然语言做室内/空间建模（需 SketchUp + SuBridge；MCP 须在设置中单独启用，默认关闭）。',
    builtin: true,
  },
] as const

export const BUILTIN_SKILL_IDS = BUILTIN_SKILLS.map((skill) => skill.id)

/** CAD MCP apps (contract placeholders; only registered presets appear in settings). */
export const CAD_MCP_APP_IDS = ['sketchup', 'revit', '3dsmax', 'solidworks'] as const
export type CadMcpAppId = (typeof CAD_MCP_APP_IDS)[number]

export const CAD_MCP_SERVER_IDS = {
  sketchup: 'sketchup-mcp-server',
  revit: 'revit-mcp-server',
  '3dsmax': '3dsmax-mcp-server',
  solidworks: 'solidworks-mcp-server',
} as const

export const SKETCHUP_MCP_SERVER_ID = CAD_MCP_SERVER_IDS.sketchup

/**
 * Skill → MCP server id hints (candidate merge only).
 * Enabling a skill NEVER flips the global MCP `enabled` flag — CAD presets stay
 * opt-in in Settings (default off). Runtime still calls `filterEnabledMcpServerIds`.
 */
export const SKILL_DEFAULT_MCP_SERVER_IDS: Readonly<Record<string, readonly string[]>> = {
  sketchup: [SKETCHUP_MCP_SERVER_ID],
  // Later: revit / 3dsmax / solidworks → [CAD_MCP_SERVER_IDS.*]
}

/** Merge skill-associated MCP ids into the assistant list (does not enable servers). */
export function resolveMcpServerIdsForSkills(
  skillIds: string[],
  mcpServerIds: string[],
): string[] {
  const merged = new Set(mcpServerIds)
  for (const skillId of skillIds) {
    for (const serverId of SKILL_DEFAULT_MCP_SERVER_IDS[skillId] ?? []) {
      merged.add(serverId)
    }
  }
  return [...merged]
}

/** Default skills for new assistants — exclude CAD skills (opt-in per assistant). */
export function getDefaultSkillIds(): string[] {
  const cadSkillIds = new Set<string>(CAD_MCP_APP_IDS)
  return BUILTIN_SKILL_IDS.filter((id) => !cadSkillIds.has(id))
}

/** 进程内内置 MCP（type: builtin） */
export const MCP_SERVER_IDS = ['filesystem', 'browser', 'github', 'sqlite', 'dify', 'hub'] as const

/** 系统预置 MCP（不可删除） */
export const DEFAULT_MCP_SERVER_IDS = [
  'local-db',
  'fetch',
  'memory',
  'python',
  'brave-search',
  'docx-mcp-server',
  'excel-mcp-server',
  SKETCHUP_MCP_SERVER_ID,
] as const

export const LOCAL_DB_MCP_SERVER_ID = 'local-db'

export const DOCX_MCP_SERVER_ID = 'docx-mcp-server'

export const EXCEL_MCP_SERVER_ID = 'excel-mcp-server'

/** 已移除、不应再挂载或注入上下文的技能 ID */
export const REMOVED_SKILL_IDS = ['office-audit'] as const

/** 已移除的 MCP preset ID（兼容旧配置过滤） */
export const REMOVED_MCP_SERVER_IDS = ['toolman-office'] as const

/** 默认启用的 MCP 服务器（全局配置与新建智能体） */
export const DEFAULT_ENABLED_MCP_SERVER_IDS = [
  'filesystem',
  'browser',
  'fetch',
  'local-db',
  'memory',
  'python',
  'docx-mcp-server',
  'excel-mcp-server',
] as const

const DEFAULT_ENABLED_MCP_SERVER_ID_SET = new Set<string>(DEFAULT_ENABLED_MCP_SERVER_IDS)

export function isDefaultEnabledMcpServer(serverId: string): boolean {
  return DEFAULT_ENABLED_MCP_SERVER_ID_SET.has(serverId)
}

export function getDefaultMcpServerIds(): string[] {
  return [...DEFAULT_ENABLED_MCP_SERVER_IDS]
}

/** 设置页 MCP 分组（顺序即页面展示顺序） */
export const MCP_SETTINGS_CATEGORIES = [
  {
    id: 'servers',
    title: 'MCP',
    description:
      '通过 Model Context Protocol 连接外部工具服务器。内置服务器使用本地实现；自定义服务器通过 stdio 子进程连接。',
    serverIds: [
      'fetch',
      'memory',
      'python',
      'brave-search',
      'docx-mcp-server',
      'excel-mcp-server',
      'filesystem',
      'browser',
      'github',
      'dify',
      'hub',
    ],
  },
  {
    id: 'cad',
    title: '设计 / CAD',
    description:
      '连接本机 CAD/DCC（SketchUp 等）。需安装对应宿主软件与 Bridge；默认关闭，按助手启用。',
    // Only registered presets — add revit/3dsmax/solidworks ids when their presets ship.
    serverIds: [SKETCHUP_MCP_SERVER_ID],
  },
  {
    id: 'database',
    title: '数据库',
    description: '查询本地 SQLite 或连接 PostgreSQL 等远程数据库',
    serverIds: ['local-db', 'sqlite'],
  },
] as const

export function getMcpSettingsCategoryId(serverId: string): string {
  for (const category of MCP_SETTINGS_CATEGORIES) {
    if ((category.serverIds as readonly string[]).includes(serverId)) {
      return category.id
    }
  }
  return 'custom'
}
