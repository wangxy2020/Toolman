import { describe, expect, it, vi } from 'vitest'

vi.mock('../task-workspace.service', () => ({
  resolveTaskToolWorkingDirectory: vi.fn(() => '/Users/wangxy/Desktop/test'),
}))

import { resolveTaskToolWorkingDirectory } from '../task-workspace.service'
import {
  normalizePlannerToolArgs,
  normalizePlannerToolName,
  normalizePlannerToolStep,
  resolvePlannerToolNameAgainstAllowed,
} from './planner-tool-utils'

describe('planner-tool-utils', () => {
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
