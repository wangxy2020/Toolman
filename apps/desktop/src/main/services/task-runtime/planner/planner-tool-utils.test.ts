import { describe, expect, it, vi } from 'vitest'

vi.mock('../task-workspace.service', () => ({
  resolveTaskToolWorkingDirectory: vi.fn(() => '/Users/wangxy/Desktop/test'),
}))

vi.mock('../task-runtime-tool-context', () => ({
  getCachedPlannerToolNames: vi.fn(() => null),
}))

vi.mock('../../mcp-client-manager.service', () => ({
  getMcpClientState: vi.fn(() => null),
}))

vi.mock('../../mcp-server-config.service', () => ({
  getMcpServer: vi.fn((id: string) =>
    id === 'sketchup-mcp-server' ? { enabled: true, type: 'stdio' } : null,
  ),
}))

vi.mock('../../agent-runtime', () => ({
  parseAssistantRuntime: vi.fn(() => ({ mcpServerIds: ['sketchup-mcp-server'], skillIds: [] })),
}))

import { tryMatchSketchUpBranchEditMacro } from '../branch-edit-macros'
import { getCachedPlannerToolNames } from '../task-runtime-tool-context'
import { resolveTaskToolWorkingDirectory } from '../task-workspace.service'
import {
  isUnsupportedPlannerTool,
  listPlannerToolNamesForTask,
  normalizePlannerToolArgs,
  normalizePlannerToolName,
  normalizePlannerToolStep,
  REMOTE_SERVER_PLANNER_TOOLS,
  resolvePlannerToolNameAgainstAllowed,
} from './planner-tool-utils'

describe('planner-tool-utils', () => {
  const su = (name: string) => `mcp__sketchup-mcp-server__${name}`
  const task = { id: 't1', assistantId: undefined, workspaceId: 'w', workspaceRoot: undefined }

  it('runs any tool the server provides, not only the ones listed by hand', () => {
    const served = [
      ...Array.from({ length: 40 }, (_, index) => su(`tool_${index}`)),
      su('get_scene_info'),
      su('a_tool_added_later'),
      su('execute_project_model'),
    ]
    vi.mocked(getCachedPlannerToolNames).mockReturnValue(served)

    expect(isUnsupportedPlannerTool(su('a_tool_added_later'), task)).toBe(false)
    expect(isUnsupportedPlannerTool(su('not_served'), task)).toBe(true)
    // The planner hint stays short: unknown extras are trimmed from it.
    const hint = listPlannerToolNamesForTask(task)
    expect(hint).toContain(su('get_scene_info'))
    expect(hint).not.toContain(su('a_tool_added_later'))
    vi.mocked(getCachedPlannerToolNames).mockReturnValue(null)
  })

  it('does not reject SketchUp steps while the server is still connecting', () => {
    expect(isUnsupportedPlannerTool(su('delete_entity'), task)).toBe(false)
    expect(isUnsupportedPlannerTool(su('organize_project_entities'), task)).toBe(false)
    expect(isUnsupportedPlannerTool(su('place_parsed_furniture'), task)).toBe(false)
  })

  it('blocks import / remodel tools only on modify-only tasks', () => {
    vi.mocked(getCachedPlannerToolNames).mockReturnValue([su('execute_project_model')])

    expect(isUnsupportedPlannerTool(su('execute_project_model'), task)).toBe(false)
    expect(
      isUnsupportedPlannerTool(su('execute_project_model'), {
        ...task,
        metadata: { branchOnlyEdit: true },
      }),
    ).toBe(true)
    vi.mocked(getCachedPlannerToolNames).mockReturnValue(null)
  })

  it('allows every SketchUp tool a quick-rule macro can emit', () => {
    const allowed = new Set(REMOTE_SERVER_PLANNER_TOOLS['sketchup-mcp-server'])
    const requests = [
      '1、将模型中的所有门窗都删除，但保留洞口。2、按模型类型创建群组。',
      '删除所有门',
      '删除 门_001',
      '删除选中',
      '改名为 主卧床',
      '放到 家具 层',
      '放大 1.2 倍',
      '右复制 500mm',
      '沙发左移 20cm',
      '旋转 45 度',
      '换成 Paint_White 材质',
      '创建一个边长1000mm的立方体',
      '在客厅加一面墙，长4000mm高2400mm',
      '建一个宽4000mm深5000mm高3000mm的矩形房间',
      '在 SketchUp 里放一张床',
    ]
    for (const request of requests) {
      const match = tryMatchSketchUpBranchEditMacro(request)
      expect(match, request).not.toBeNull()
      for (const step of match!.steps) {
        const short = step.tool?.toolName.split('__').pop()
        if (short) expect(allowed.has(short), `${request} → ${short}`).toBe(true)
      }
    }
  })

  it('maps common hallucinated tool names', () => {
    expect(normalizePlannerToolName('web_search')).toBe('brave_web_search')
    expect(normalizePlannerToolName('create_file')).toBe('fs_write')
    expect(normalizePlannerToolName('read_excel')).toBe('mcp__excel-mcp-server__read_excel')
    // Skill id must NOT coerce to room shell (cube/wall/furniture misroute class).
    expect(normalizePlannerToolName('sketchup')).toBe(
      'mcp__sketchup-mcp-server__get_bridge_info',
    )
    expect(normalizePlannerToolName('su')).toBe('mcp__sketchup-mcp-server__get_bridge_info')
  })

  it('resolves short SketchUp tool names against allowed MCP names', () => {
    const allowed = [
      'mcp__sketchup-mcp-server__create_box',
      'mcp__sketchup-mcp-server__get_scene_info',
      'fs_list',
    ]
    expect(resolvePlannerToolNameAgainstAllowed('create_box', allowed)).toBe(
      'mcp__sketchup-mcp-server__create_box',
    )
  })

  it('maps bare sketchup skill id onto get_bridge_info, not room shell', () => {
    const allowed = [
      'mcp__sketchup-mcp-server__get_bridge_info',
      'mcp__sketchup-mcp-server__import_source_pipeline',
      'mcp__sketchup-mcp-server__build_and_execute_rectangular_space',
      'fs_list',
    ]
    expect(resolvePlannerToolNameAgainstAllowed('sketchup', allowed)).toBe(
      'mcp__sketchup-mcp-server__get_bridge_info',
    )
  })

  it('rewrites execute_bridge_operation_batch operations into operations_json', () => {
    const args = normalizePlannerToolArgs(
      'mcp__sketchup-mcp-server__execute_bridge_operation_batch',
      {
        operations: [{ operation_type: 'create_box', payload: { width: 1000 } }],
      },
      '/tmp',
    )
    expect(args.operations).toBeUndefined()
    expect(JSON.parse(String(args.operations_json))).toEqual([
      { operation_type: 'create_box', payload: { width: 1000 } },
    ])
  })

  it('rewrites create_box position array into corner_x/y/z', () => {
    const args = normalizePlannerToolArgs(
      'mcp__sketchup-mcp-server__create_box',
      { width: 1000, depth: 1000, height: 1000, position: [0, 0, 0] },
      '/tmp',
    )
    expect(args).toMatchObject({
      corner_x: 0,
      corner_y: 0,
      corner_z: 0,
      width: 1000,
      depth: 1000,
      height: 1000,
    })
    expect(args.position).toBeUndefined()
  })

  it('rewrites create_wall start_point/end_point arrays', () => {
    const args = normalizePlannerToolArgs(
      'create_wall',
      {
        start_point: [0, 0, 0],
        end_point: [4000, 0, 0],
        height: 2400,
        thickness: 120,
      },
      '/tmp',
    )
    expect(args).toMatchObject({
      start_x: 0,
      start_y: 0,
      start_z: 0,
      end_x: 4000,
      end_y: 0,
      end_z: 0,
      height: 2400,
      thickness: 120,
    })
  })

  it('rewrites /test style paths to relative names', () => {
    const wd = '/tmp/toolman-planner'
    const args = normalizePlannerToolArgs('fs_list', { path: '/test' }, wd)
    expect(args.path).toBe('test')
  })

  it('injects project_path for list_project_components when args are empty', () => {
    const args = normalizePlannerToolArgs(
      'mcp__sketchup-mcp-server__list_project_components',
      {},
      '/Users/wangxy/Desktop/su-project',
    )
    // Absolute WD normalizes to "." relative to itself (same as phased plans).
    expect(args.project_path).toBe('.')
  })

  it('normalizes excel file paths for read_excel', () => {
    vi.mocked(resolveTaskToolWorkingDirectory).mockReturnValue('/Users/wangxy/Desktop/test')

    const normalized = normalizePlannerToolStep(
      'read_excel',
      JSON.stringify({ filePath: '/Users/wangxy/Desktop/test/IPC_Payment_data/project_ipc_data.xlsx' }),
      {
        id: '550e8400-e29b-41d4-a716-446655440010',
        workspaceId: '00000000-0000-0000-0000-000000000002',
        assistantId: 'assistant-1',
      },
    )

    expect(normalized.toolName).toBe('mcp__excel-mcp-server__read_excel')
    expect(JSON.parse(normalized.argsJson).filePath).toBe(
      'IPC_Payment_data/project_ipc_data.xlsx',
    )
  })

  it('repairs illegal import_source_pipeline argsJson with spaced DWG path', () => {
    vi.mocked(resolveTaskToolWorkingDirectory).mockReturnValue('/tmp/toolman-planner')

    const normalized = normalizePlannerToolStep(
      'mcp__sketchup-mcp-server__import_source_pipeline',
      '{project_path: ".", source_path: PLY_floor plan.dwg, import_id: import_001}',
      {
        id: '550e8400-e29b-41d4-a716-446655440010',
        workspaceId: '00000000-0000-0000-0000-000000000002',
        assistantId: 'assistant-1',
      },
    )

    const args = JSON.parse(normalized.argsJson) as Record<string, unknown>
    expect(args.source_path).toBe('PLY_floor plan.dwg')
    expect(args.project_path).toBe('.')
    expect(args.import_id).toBe('import_001')
  })
})
