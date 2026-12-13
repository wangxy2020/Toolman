import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it, vi, beforeEach } from 'vitest'

import type { AgentTask } from '@toolman/shared'

vi.mock('./store', () => ({
  getAgentTask: vi.fn(),
  updateAgentTaskRecord: vi.fn(),
}))

vi.mock('./resolve-models', () => ({
  resolveTaskPlannerModelId: vi.fn(() => undefined),
  resolveTaskExecutorModelId: vi.fn(() => undefined),
}))

vi.mock('./workflow-task-criteria', () => ({
  syncWorkflowCriteriaOntoTask: vi.fn((task: AgentTask) => task),
}))

vi.mock('./orchestrator/orchestrator.service', () => ({
  runTaskOrchestrator: vi.fn(),
}))

vi.mock('../../db/repos', () => ({
  getMessageRepository: vi.fn(() => ({
    update: vi.fn(),
  })),
}))

vi.mock('../agent-generation/emit', () => ({
  emitStreamEvent: vi.fn(),
}))

vi.mock('./task-event-log', () => ({
  clearTaskEventLog: vi.fn(),
}))

vi.mock('./task-output-files', () => ({
  discoverTaskOutputFilePaths: vi.fn(() => []),
  resolveTaskOutputFileLinks: vi.fn(() => []),
  collectTaskOutputPathsFromHistory: vi.fn(() => []),
  extractFileCandidatesFromText: vi.fn((text: string) => {
    const match = text.match(/([^\s]+\.(?:xlsx?|csv|docx?|pdf|txt|md))/i)
    return match?.[1] ? [match[1]] : []
  }),
  resolveTaskOutputFilePath: vi.fn((_task: unknown, candidate: string) => candidate),
}))

import { clearTaskEventLog } from './task-event-log'
import { resolveTaskOutputFileLinks } from './task-output-files'
import { getAgentTask, updateAgentTaskRecord } from './store'
import {
  buildTaskAssistantContentBlocks,
  buildTaskAssistantReply,
  localizeTaskFailureReason,
  normalizeTaskAssistantText,
  prepareTaskForChatSend,
} from './chat-task-send.service'

const baseTask = (): AgentTask => ({
  id: '550e8400-e29b-41d4-a716-446655440000',
  workspaceId: '00000000-0000-0000-0000-000000000002',
  title: 'Chat task',
  goal: '整理 notes 目录',
  status: 'pending',
  retryCount: 0,
  history: [],
  budget: {
    preset: 'network',
    maxPlannerTokens: 8000,
    maxExecutorTokensPerStep: 4000,
    maxReflectionTokens: 4000,
    maxTotalTokens: 120_000,
    maxSteps: 30,
    used: { planner: 0, executor: 0, reflection: 0, total: 0 },
  },
  metadata: {},
  createdAt: Date.now(),
  updatedAt: Date.now(),
})

describe('prepareTaskForChatSend', () => {
  beforeEach(() => {
    vi.mocked(getAgentTask).mockReset()
    vi.mocked(updateAgentTaskRecord).mockReset()
  })

  function mockTaskStore(initial: AgentTask) {
    let current = { ...initial, history: [...initial.history] }
    vi.mocked(getAgentTask).mockImplementation(() => ({ ...current, history: [...current.history] }))
    vi.mocked(updateAgentTaskRecord).mockImplementation((_taskId, patch) => {
      current = {
        ...current,
        ...patch,
        history: patch.history ?? current.history,
        metadata: patch.metadata ?? current.metadata,
      } as AgentTask
      return { ...current, history: [...current.history] }
    })
    return () => current
  }

  it('resets terminal tasks for a new chat run', () => {
    const task = { ...baseTask(), status: 'completed' as const, history: [{ id: '1', kind: 'tool' as const, title: 'x', status: 'completed' as const, retryCount: 0 }] }
    mockTaskStore(task)

    const result = prepareTaskForChatSend(task.id, '新的目标')

    expect(result.status).toBe('pending')
    expect(result.history).toEqual([])
    expect(result.goal).toBe('新的目标')
    expect(clearTaskEventLog).toHaveBeenCalled()
  })


  it('resets active tasks when goal changes', () => {
    const task = {
      ...baseTask(),
      history: [{ id: '1', kind: 'tool' as const, title: 'x', status: 'pending' as const, retryCount: 0 }],
    }
    mockTaskStore(task)

    const result = prepareTaskForChatSend(task.id, '调整后的目标')

    expect(result.goal).toBe('调整后的目标')
    expect(result.history).toEqual([])
    expect(result.status).toBe('pending')
    expect(clearTaskEventLog).toHaveBeenCalled()
  })

  it('does not reset an executing task when follow-up text differs slightly', () => {
    const task = {
      ...baseTask(),
      status: 'executing' as const,
      goal: '整理 notes 目录',
      history: [{ id: '1', kind: 'tool' as const, title: 'x', status: 'completed' as const, retryCount: 0 }],
    }
    mockTaskStore(task)

    const result = prepareTaskForChatSend(task.id, '整理 notes 目录并导出 CSV')

    expect(result.goal).toBe('整理 notes 目录')
    expect(result.history).toHaveLength(1)
    // Model sync may patch planner/executor ids; goal/history must stay intact.
    expect(result.status).toBe('executing')
  })

  it('keeps SketchUp trunk history for small incremental edits', () => {
    const history = [
      {
        id: '1',
        kind: 'tool' as const,
        title: 'P1 桥接检查',
        status: 'completed' as const,
        retryCount: 0,
        lane: 'trunk' as const,
        trunkKey: 'bridge',
      },
      {
        id: '2',
        kind: 'tool' as const,
        title: 'P5 三级分组',
        status: 'completed' as const,
        retryCount: 0,
        lane: 'trunk' as const,
        trunkKey: 'organize',
      },
      {
        id: '3',
        kind: 'tool' as const,
        title: 'P6 场景验收',
        status: 'completed' as const,
        retryCount: 0,
        lane: 'trunk' as const,
        trunkKey: 'scene',
      },
    ]
    const task = {
      ...baseTask(),
      status: 'completed' as const,
      goal: '按平面图在SU中建模',
      history,
    }
    mockTaskStore(task)
    vi.mocked(clearTaskEventLog).mockClear()

    const result = prepareTaskForChatSend(task.id, '沙发左移 20cm')

    expect(result.status).toBe('pending')
    expect(result.goal).toBe('沙发左移 20cm')
    expect(result.history.length).toBeGreaterThanOrEqual(3)
    expect(result.history.map((step) => step.title).slice(0, 3)).toEqual([
      'P1 桥接检查',
      'P5 三级分组',
      'P6 场景验收',
    ])
    // Deterministic macro: branch-only + steps appended; planner must skip LLM/P1–P8.
    expect(result.metadata?.branchMacroApplied).toBe(true)
    expect(result.metadata?.branchOnlyEdit).toBe(true)
    expect(result.history.some((step) => /平移|选中/i.test(step.title))).toBe(true)
    expect(clearTaskEventLog).not.toHaveBeenCalled()
  })

  it('rebuilds floors instead of treating a contour floor request as a branch tweak', () => {
    const task = {
      ...baseTask(),
      status: 'completed' as const,
      title: '按照墙体内轮廓，创建地面，厚度50mm。',
      goal: '按照墙体内轮廓，创建地面，厚度50mm。',
      history: [
        {
          id: '1',
          kind: 'tool' as const,
          title: '创建地面 主卧',
          status: 'completed' as const,
          retryCount: 0,
          lane: 'trunk' as const,
        },
      ],
    }
    mockTaskStore(task)

    const result = prepareTaskForChatSend(task.id, '按照墙体内轮廓，创建地面，厚度50mm。')

    expect(result.history).toEqual([])
    expect(result.metadata?.branchOnlyEdit).toBeUndefined()
  })

  it('still resets SketchUp history for a full rebuild goal', () => {
    const task = {
      ...baseTask(),
      status: 'completed' as const,
      goal: '按平面图在SU中建模',
      history: [
        {
          id: '1',
          kind: 'tool' as const,
          title: 'P1 桥接检查',
          status: 'completed' as const,
          retryCount: 0,
          lane: 'trunk' as const,
        },
      ],
    }
    mockTaskStore(task)

    const result = prepareTaskForChatSend(task.id, '按平面图重新建模')

    expect(result.history).toEqual([])
    expect(result.goal).toBe('按平面图重新建模')
    expect(result.metadata?.branchOnlyEdit).toBeUndefined()
    expect(clearTaskEventLog).toHaveBeenCalled()
  })
})

describe('buildTaskAssistantReply', () => {
  it('uses reflection summary for completed tasks', () => {
    const task: AgentTask = {
      ...baseTask(),
      status: 'completed',
      metadata: {
        lastReflection: {
          verdict: 'pass',
          reason: 'ok',
          summary: '已完成文件整理',
        },
      },
    }

    expect(buildTaskAssistantReply(task)).toBe('已完成文件整理')
  })

  it('replaces unreliable reflection summary when output files exist', () => {
    vi.mocked(resolveTaskOutputFileLinks).mockReturnValueOnce(['/tmp/directory_list.xlsx'])

    const task: AgentTask = {
      ...baseTask(),
      status: 'completed',
      metadata: {
        lastReflection: {
          verdict: 'pass',
          summary:
            '已扫描文件夹内容并通过 Python 脚本生成 Excel 目录，未包含任务图标。',
        },
      },
    }

    expect(buildTaskAssistantReply(task)).toBe('任务已完成，生成的文件见下方链接。')
  })

  it('includes failure reason for failed tasks', () => {
    const task: AgentTask = {
      ...baseTask(),
      status: 'failed',
      metadata: {
        executorFailureReason: 'tool boom',
      },
    }

    expect(buildTaskAssistantReply(task)).toBe('任务失败：tool boom')
  })

  it('dedupes SketchUp step digest and surfaces scene modeling result once', () => {
    const task: AgentTask = {
      ...baseTask(),
      goal: '按平面图在SU中建模',
      status: 'completed',
      history: [
        {
          id: '1',
          kind: 'tool',
          title: 'P1 桥接检查',
          status: 'completed',
          retryCount: 0,
          input: { toolName: 'mcp__sketchup-mcp-server__get_bridge_info', argsJson: '{}' },
          output: { text: 'bridge ok' },
        },
        {
          id: '2',
          kind: 'tool',
          title: 'P6 场景验收',
          status: 'completed',
          retryCount: 0,
          input: { toolName: 'mcp__sketchup-mcp-server__get_scene_info', argsJson: '{}' },
          output: { text: 'entities=12 bbox=[0,0,0,4000,5000,2800]' },
        },
        {
          id: '3',
          kind: 'tool',
          title: 'P1 桥接检查',
          status: 'completed',
          retryCount: 0,
          input: { toolName: 'mcp__sketchup-mcp-server__get_bridge_info', argsJson: '{}' },
          output: { text: 'bridge ok again' },
        },
        {
          id: '4',
          kind: 'tool',
          title: 'P6 场景验收',
          status: 'completed',
          retryCount: 0,
          input: { toolName: 'mcp__sketchup-mcp-server__get_scene_info', argsJson: '{}' },
          output: { text: 'entities=12 bbox=[0,0,0,4000,5000,2800]' },
        },
      ],
      metadata: {
        lastReflection: {
          verdict: 'pass',
          summary: '建模完成',
        },
      },
    }

    const reply = buildTaskAssistantReply(task)
    expect(reply.match(/## 步骤进度/g)).toHaveLength(1)
    expect(reply.match(/P1 桥接检查/g)).toHaveLength(1)
    expect(reply.match(/P6 场景验收/g)).toHaveLength(1)
    expect(reply).toContain('### 建模结果（场景）')
    expect(reply).toContain('已读取场景信息')
    expect(reply).not.toMatch(/\bbounding_box\b/)
  })

  it('surfaces import extract summary for user confirmation', () => {
    const root = mkdtempSync(join(tmpdir(), 'tm-su-import-digest-'))
    writeFileSync(
      join(root, 'design_model.json'),
      JSON.stringify({
        project_name: 'su test',
        metadata: {
          ceiling_height: 2800,
          execution_sync: { status: 'dirty', reason: 'floorplan_imported' },
        },
        spaces: {
          import_001_space_001: {
            type: 'other',
            bounds: { min: [0, 0, 0], max: [6000, 4000, 2800] },
          },
        },
        walls: {
          import_001_wall_south: {
            height: 2800,
            thickness: 120,
            path: [
              [0, 0, 0],
              [6000, 0, 0],
            ],
          },
        },
        openings: {},
        quality_flags: [
          { code: 'source_interpretation_used', message: 'source interpretation used' },
        ],
      }),
    )

    const task: AgentTask = {
      ...baseTask(),
      goal: '解析 PLY_floor plan.dwg 图纸并提取可用于建模的结构化信息',
      status: 'completed',
      workspaceRoot: root,
      history: [
        {
          id: '1',
          kind: 'tool',
          title: '导入 DWG 图纸到 SketchUp 模型中',
          status: 'completed',
          retryCount: 0,
          input: {
            toolName: 'mcp__sketchup-mcp-server__import_source_pipeline',
            argsJson: '{}',
          },
          output: {
            text: JSON.stringify({
              import_id: 'import_001',
              status: 'imported',
              mode: 'coarse',
              requested_mode: 'standard',
            }),
          },
        },
        {
          id: '2',
          kind: 'tool',
          title: '检查项目状态以确认导入和准备情况',
          status: 'completed',
          retryCount: 0,
          input: {
            toolName: 'mcp__sketchup-mcp-server__get_project_state',
            argsJson: '{}',
          },
          output: { text: '{"project_path":"."}' },
        },
      ],
      metadata: {
        lastReflection: {
          verdict: 'pass',
          summary: '已导入，准备下一阶段',
        },
      },
    }

    const reply = buildTaskAssistantReply(task)
    expect(reply).toContain('### 提取结果（请确认）')
    expect(reply).toContain('import_001')
    expect(reply).toContain('6m × 4m × 2.8m')
    expect(reply).toContain('墙体：1')
    expect(reply).toContain('coarse 占位壳')
    expect(reply).toContain('floorplan_parse_report.md')
  })


  it('localizes English place_component validation failures', () => {
    const task: AgentTask = {
      ...baseTask(),
      status: 'failed',
      metadata: {
        executorFailureReason:
          'Error executing tool place_component: 1 validation error for place_componentArguments\ncomponent_name\n  Field required [type=missing, input_value={}, input_type=dict]',
      },
    }
    expect(buildTaskAssistantReply(task)).toContain('缺少必填参数 component_name')
    expect(buildTaskAssistantReply(task)).not.toContain('input_value={}')
  })

  it('localizes extract_floorplan_source import_id validation failures', () => {
    const raw =
      "Error: Error executing tool extract_floorplan_source: 1 validation error for extract_floorplan_sourceArguments\nimport_id\n  Field required [type=missing, input_value={'source_file': '03_P1平'}, input_type=dict]"
    expect(localizeTaskFailureReason(raw)).toContain('缺少 import_id')
    expect(localizeTaskFailureReason(raw)).not.toContain('input_value')
  })

  it('normalizes task text and removes inline path when file links exist', () => {
    expect(
      normalizeTaskAssistantText('✅ 文件已生成！ 路径：`demo.xlsx`', ['/tmp/demo.xlsx']),
    ).toBe('✅ 文件已生成！')
    expect(
      normalizeTaskAssistantText('✅ 文件已生成\n保存位置： /tmp/demo.xlsx', ['/tmp/demo.xlsx']),
    ).toBe('✅ 文件已生成')
  })

  it('keeps reflection summary when output files exist on failed task', () => {
    vi.mocked(resolveTaskOutputFileLinks).mockReturnValueOnce(['/tmp/demo.xlsx'])

    const task: AgentTask = {
      ...baseTask(),
      status: 'failed',
      metadata: {
        executorFailureReason: 'reflection mismatch',
        lastReflection: {
          verdict: 'fail',
          reason: 'reflection mismatch',
          summary: '✅ 文件已生成！ 路径：demo.xlsx',
        },
      },
    }

    const reply = buildTaskAssistantReply(task)
    expect(reply).toContain('✅ 文件已生成')
    expect(reply).toContain('reflection mismatch')
  })
})

describe('buildTaskAssistantContentBlocks', () => {
  beforeEach(() => {
    vi.mocked(resolveTaskOutputFileLinks).mockReset()
    vi.mocked(resolveTaskOutputFileLinks).mockReturnValue([])
  })

  it('includes completed and skipped tool cards from history', () => {
    const task: AgentTask = {
      ...baseTask(),
      status: 'completed',
      history: [
        {
          id: 't1',
          kind: 'tool',
          title: 'P1 桥接检查',
          status: 'completed',
          retryCount: 0,
          input: { toolName: 'mcp__sketchup-mcp-server__get_bridge_info', argsJson: '{}' },
          output: { text: 'bridge ok' },
        },
        {
          id: 't2',
          kind: 'tool',
          title: '可选截图',
          status: 'skipped',
          retryCount: 0,
          input: { toolName: 'mcp__sketchup-mcp-server__capture_design', argsJson: '{}' },
          error: '可选步骤已跳过',
        },
      ],
    }

    const blocks = buildTaskAssistantContentBlocks(task)
    const tools = blocks.filter((block) => block.type === 'tool')
    expect(tools).toHaveLength(2)
    expect(tools.map((block) => (block.type === 'tool' ? block.name : ''))).toEqual([
      'mcp__sketchup-mcp-server__get_bridge_info',
      'mcp__sketchup-mcp-server__capture_design',
    ])
  })

  it('includes local_file_links when output files are discovered', () => {
    vi.mocked(resolveTaskOutputFileLinks).mockReturnValue([
      '/Users/demo/project/directory_listing.csv',
    ])

    const task: AgentTask = {
      ...baseTask(),
      status: 'completed',
      metadata: {
        lastReflection: {
          verdict: 'pass',
          summary: '已将目录清单写入 directory_listing.csv。',
        },
      },
    }

    const blocks = buildTaskAssistantContentBlocks(task)
    expect(blocks.some((block) => block.type === 'text')).toBe(true)
    expect(blocks.some((block) => block.type === 'local_file_links')).toBe(true)
    expect(blocks.some((block) => block.type === 'task_progress')).toBe(false)
    const links = blocks.find((block) => block.type === 'local_file_links')
    expect(links?.type).toBe('local_file_links')
    if (links?.type === 'local_file_links') {
      expect(links.paths).toContain('/Users/demo/project/directory_listing.csv')
      expect(links.title).toBe('生成的文件')
    }
  })
})
