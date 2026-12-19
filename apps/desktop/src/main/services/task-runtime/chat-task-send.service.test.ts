import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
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

vi.mock('../blob.service', () => ({
  writeBlobFromBuffer: vi.fn((data: Buffer, mimeType: string) => ({
    hash: `hash-${data.byteLength}`,
    mimeType,
  })),
}))

vi.mock('./task-workspace.service', () => ({
  resolveTaskToolWorkingDirectory: vi.fn(() => ''),
}))

vi.mock('./task-output-files', () => ({
  discoverTaskOutputFilePaths: vi.fn(() => []),
  resolveTurnOutputFileLinks: vi.fn(() => []),
  currentTurnHistory: (task: { history: unknown[]; metadata?: { turnHistoryStart?: number } }) =>
    task.history.slice(Number(task.metadata?.turnHistoryStart ?? 0)),
  collectTaskOutputPathsFromHistory: vi.fn(() => []),
  extractFileCandidatesFromText: vi.fn((text: string) => {
    const match = text.match(/([^\s]+\.(?:xlsx?|csv|docx?|pdf|txt|md))/i)
    return match?.[1] ? [match[1]] : []
  }),
  resolveTaskOutputFilePath: vi.fn((_task: unknown, candidate: string) => candidate),
}))

import { clearTaskEventLog } from './task-event-log'
import { resolveTaskToolWorkingDirectory } from './task-workspace.service'
import { resolveTurnOutputFileLinks } from './task-output-files'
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

  it('adds every message to a SketchUp agent task as a new turn, whatever it says', () => {
    for (const text of ['沙发左移 20cm', '按平面图重新建模', '确认']) {
      const history = [
        {
          id: '1',
          kind: 'tool' as const,
          title: 'toolman_floorplan_parse_pipeline',
          status: 'completed' as const,
          retryCount: 0,
        },
        { id: '2', kind: 'tool' as const, title: 'bash', status: 'pending' as const, retryCount: 0 },
      ]
      const task = {
        ...baseTask(),
        status: 'completed' as const,
        goal: '按平面图在SU中建模',
        history,
        metadata: { agentLoop: true, awaitingFloorplanConfirm: true, finishOverride: { gaps: ['x'], reason: 'y' } },
      }
      mockTaskStore(task)
      vi.mocked(clearTaskEventLog).mockClear()

      const result = prepareTaskForChatSend(task.id, text)

      expect(result.status).toBe('pending')
      expect(result.goal).toBe(text)
      expect(result.history.map((step) => step.status)).toEqual(['completed', 'skipped'])
      expect(result.metadata?.userTurns).toEqual([
        { text: '按平面图在SU中建模', historyStart: 0 },
        { text, historyStart: 2 },
      ])
      expect(result.metadata?.turnHistoryStart).toBe(2)
      expect(result.metadata?.awaitingFloorplanConfirm).toBe(false)
      expect(result.metadata?.finishOverride).toBeUndefined()
      expect(clearTaskEventLog).toHaveBeenCalled()
    }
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
    vi.mocked(resolveTurnOutputFileLinks).mockReturnValueOnce(['/tmp/directory_list.xlsx'])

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
        agentLoop: true,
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
        agentLoop: true,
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
  })

  it('merges post-parse confirmation into one short reply', () => {
    const root = mkdtempSync(join(tmpdir(), 'tm-su-parse-digest-'))
    mkdirSync(join(root, 'scripts/su_phases'), { recursive: true })
    writeFileSync(
      join(root, 'scripts/su_phases/floorplan_parse_report.md'),
      [
        '# 平面图识别报告（矢量）',
        '',
        '- 源文件：`plan.dwg`',
        '- 墙段数：12（已写入 source_interpretation.json）',
        '- 外接范围约：10.2m × 8.4m（mm）',
        '',
        '## 图层域盘点（含水电预留）',
        '',
        '- **walls**：WALL×40',
        '',
        '## 房间净高（同一版图内按位置区分同名房间）',
        '',
        '- 主卧：室内净高 2600mm',
        '- 次卧：室内净高 2600mm',
        '',
        '## 自检问题',
        '',
        '- [待确认] 窗高没有图纸标注，建模前需要确认。',
        '- [已自动处理] 已合并共线重复墙段。',
        '',
        '## 建模前置清单',
        '',
        '- [ ] 核对墙厚',
        '',
        '这段报告正文只应留在文件里，不应整段贴进聊天。',
      ].join('\n'),
    )
    writeFileSync(
      join(root, 'scripts/su_phases/floorplan_parse.json'),
      JSON.stringify({
        source_file: 'plan.dwg',
        wall_segment_count: 12,
        furniture_item_count: 3,
        room_texts: ['主卧', '次卧'],
        extent: { width: 10200, depth: 8400 },
        room_ceilings: [
          { name: '主卧', ceiling_mm: 2600 },
          { name: '次卧', ceiling_mm: 2600 },
        ],
        wall_face_pairing: { thickness_mm: [{ thickness: 200, count: 8 }] },
        modeling_allowed: true,
      }),
    )
    writeFileSync(
      join(root, 'scripts/su_phases/source_interpretation.json'),
      JSON.stringify({
        walls: Array.from({ length: 12 }, () => ({})),
        openings: [{ type: 'window' }, { type: 'door' }],
        rooms: [{}, {}],
        furniture: [{}, {}, {}],
        modeling_allowed: true,
        quality_issues: [
          { severity: 'warning', message: '窗高没有图纸标注，建模前需要确认。' },
          { severity: 'info', message: '已合并共线重复墙段。' },
        ],
      }),
    )
    writeFileSync(
      join(root, 'design_model.json'),
      JSON.stringify({
        project_name: 'su test',
        metadata: {
          ceiling_height: 2600,
          execution_sync: { status: 'dirty', reason: 'floorplan_imported' },
        },
        spaces: {
          space_001: { type: 'bedroom', bounds: { min: [0, 0, 0], max: [3600, 3200, 2600] } },
        },
        walls: {
          wall_south: {
            height: 2600,
            thickness: 200,
            path: [
              [0, 0, 0],
              [3600, 0, 0],
            ],
          },
          wall_east: {
            height: 2600,
            thickness: 200,
            path: [
              [3600, 0, 0],
              [3600, 3200, 0],
            ],
          },
        },
        openings: { win_001: { type: 'window', width: 1500 } },
      }),
    )

    const task: AgentTask = {
      ...baseTask(),
      goal: '解析 plan.dwg 图纸并提取可用于建模的结构化信息',
      status: 'completed',
      workspaceRoot: root,
      history: [
        {
          id: '1',
          kind: 'tool',
          title: 'toolman_floorplan_vector_parse',
          status: 'completed',
          retryCount: 0,
          input: { toolName: 'toolman_floorplan_vector_parse', argsJson: '{}' },
          output: { text: 'parsed' },
        },
        {
          id: '2',
          kind: 'tool',
          title: '导入图纸',
          status: 'completed',
          retryCount: 0,
          input: {
            toolName: 'mcp__sketchup-mcp-server__import_source_pipeline',
            argsJson: '{}',
          },
          output: { text: JSON.stringify({ import_id: 'import_001', status: 'imported', mode: 'standard' }) },
        },
      ],
      metadata: {
        agentLoop: true,
        awaitingFloorplanConfirm: true,
        floorplanConfirmation: {
          pending: ['窗高没有图纸标注，建模前需要确认。'],
          autoFixedCount: 1,
        },
        lastReflection: {
          verdict: 'pass',
          summary: '识别完成，落模前请确认 1 项：\n1. 窗高没有图纸标注，建模前需要确认。',
        },
      },
    }

    const reply = buildTaskAssistantReply(task)
    expect(reply).toContain('### 图纸识别（请确认）')
    expect(reply).toContain('墙段 12')
    expect(reply).toContain('房间 2')
    expect(reply).toContain('洞口 2')
    expect(reply).toContain('家具 3')
    expect(reply).toContain('房间净高：2.6m')
    expect(reply).toContain('窗高没有图纸标注，建模前需要确认。')
    expect(reply.match(/窗高没有图纸标注，建模前需要确认。/g)).toHaveLength(1)
    expect(reply).toContain('### 落模数据')
    expect(reply).toContain('墙体：2 · 门窗洞口：1')
    expect(reply).toContain('确认以上数量、净高和待确认项后即可落模。')
    expect(reply).not.toContain('## 步骤进度')
    expect(reply).not.toContain('## 图层域盘点')
    expect(reply).not.toContain('## 建模前置清单')
    expect(reply).not.toContain('这段报告正文只应留在文件里')
    expect(reply).not.toContain('- wall_south')
    expect(reply).not.toContain('识别完成，落模前请确认 1 项')

    // The model, not the wording, decides whether the parse waits for confirmation.
    const modelingReply = buildTaskAssistantReply({
      ...task,
      metadata: { ...task.metadata, awaitingFloorplanConfirm: false },
    })
    expect(modelingReply).not.toContain('### 图纸识别（请确认）')
    expect(modelingReply).not.toContain('确认以上数量、净高和待确认项后即可落模。')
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
    vi.mocked(resolveTurnOutputFileLinks).mockReturnValueOnce(['/tmp/demo.xlsx'])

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
    vi.mocked(resolveTurnOutputFileLinks).mockReset()
    vi.mocked(resolveTurnOutputFileLinks).mockReturnValue([])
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
    vi.mocked(resolveTurnOutputFileLinks).mockReturnValue([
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

  it('attaches the design_model QA preview after a raster parse imports', () => {
    const root = mkdtempSync(join(tmpdir(), 'tm-chat-raster-preview-'))
    mkdirSync(join(root, 'scripts', 'su_phases'), { recursive: true })
    writeFileSync(
      join(root, 'scripts/su_phases/floorplan_parse.json'),
      JSON.stringify({ source_kind: 'raster', source_file: 'floor plan3.jpg' }),
    )
    writeFileSync(join(root, 'scripts/su_phases/floorplan_wall_overlay.png'), Buffer.from('copied-source'))
    writeFileSync(join(root, 'floor plan3.jpg'), Buffer.from('source-jpg'))
    writeFileSync(join(root, 'scripts/su_phases/design_model_preview.svg'), '<svg>QA PASSED</svg>')
    writeFileSync(join(root, 'scripts/su_phases/surface_preview.svg'), '<svg>地面预览</svg>')
    vi.mocked(resolveTaskToolWorkingDirectory).mockReturnValue(root)

    const task: AgentTask = {
      ...baseTask(),
      status: 'completed',
      history: [
        {
          id: 'parse-1',
          kind: 'tool',
          title: 'toolman_floorplan_parse_pipeline',
          status: 'completed',
          retryCount: 0,
          input: { toolName: 'toolman_floorplan_parse_pipeline', argsJson: '{}' },
          output: { text: '{"status":"passed","source_kind":"raster"}' },
        },
        {
          id: 'import-1',
          kind: 'tool',
          title: 'import_floorplan_to_model',
          status: 'completed',
          retryCount: 0,
          input: { toolName: 'mcp__sketchup-mcp-server__import_floorplan_to_model', argsJson: '{}' },
          output: { text: '{"status":"imported","import_id":"import_001"}' },
        },
      ],
    }

    const blocks = buildTaskAssistantContentBlocks(task)
    const images = blocks.filter((block) => block.type === 'image')
    expect(images).toHaveLength(1)
    const image = images[0]
    expect(image?.type).toBe('image')
    if (image?.type === 'image') {
      expect(image.path).toBe(join(root, 'scripts/su_phases/design_model_preview.svg'))
      expect(image.mimeType).toBe('image/svg+xml')
      expect(image.alt).toContain('QA')
    }
  })

  it('does not attach the source floorplan image when raster parse has not imported', () => {
    const root = mkdtempSync(join(tmpdir(), 'tm-chat-raster-no-qa-'))
    mkdirSync(join(root, 'scripts', 'su_phases'), { recursive: true })
    writeFileSync(
      join(root, 'scripts/su_phases/floorplan_parse.json'),
      JSON.stringify({ source_kind: 'raster', source_file: 'floor plan3.jpg' }),
    )
    writeFileSync(join(root, 'scripts/su_phases/floorplan_wall_overlay.png'), Buffer.from('copied-source'))
    writeFileSync(join(root, 'floor plan3.jpg'), Buffer.from('source-jpg'))
    vi.mocked(resolveTaskToolWorkingDirectory).mockReturnValue(root)

    const task: AgentTask = {
      ...baseTask(),
      status: 'completed',
      history: [
        {
          id: 'parse-1',
          kind: 'tool',
          title: 'toolman_floorplan_parse_pipeline',
          status: 'completed',
          retryCount: 0,
          input: { toolName: 'toolman_floorplan_parse_pipeline', argsJson: '{}' },
          output: { text: '{"status":"needs_vision","source_kind":"raster"}' },
        },
      ],
    }

    const blocks = buildTaskAssistantContentBlocks(task)
    expect(blocks.some((block) => block.type === 'image')).toBe(false)
  })

  it('shows the QA preview instead of the surface preview when both exist', () => {
    const root = mkdtempSync(join(tmpdir(), 'tm-chat-qa-preview-'))
    mkdirSync(join(root, 'scripts', 'su_phases'), { recursive: true })
    writeFileSync(
      join(root, 'scripts/su_phases/floorplan_parse.json'),
      JSON.stringify({ source_kind: 'raster', source_file: 'scripts/su_phases/floorplan_wall_overlay.png' }),
    )
    writeFileSync(join(root, 'scripts/su_phases/design_model_preview.svg'), '<svg>QA PASSED</svg>')
    writeFileSync(join(root, 'scripts/su_phases/surface_preview.svg'), '<svg>地面 1 块</svg>')
    vi.mocked(resolveTaskToolWorkingDirectory).mockReturnValue(root)

    const task: AgentTask = {
      ...baseTask(),
      status: 'failed',
      history: [
        {
          id: 'parse-1',
          kind: 'tool',
          title: 'toolman_floorplan_vector_parse',
          status: 'completed',
          retryCount: 0,
          input: { toolName: 'toolman_floorplan_vector_parse', argsJson: '{"source":"floorplan.dwg"}' },
          output: { text: '{"source_kind":"raster"}' },
        },
      ],
    }

    const blocks = buildTaskAssistantContentBlocks(task)
    const image = blocks.find((block) => block.type === 'image')
    expect(image?.type).toBe('image')
    if (image?.type === 'image') {
      expect(image.path).toBe(join(root, 'scripts/su_phases/design_model_preview.svg'))
    }
  })

  it('shows the generated surface preview in the message when the raster import did not produce a QA preview', () => {
    const root = mkdtempSync(join(tmpdir(), 'tm-chat-raster-surface-'))
    mkdirSync(join(root, 'scripts', 'su_phases'), { recursive: true })
    writeFileSync(
      join(root, 'scripts/su_phases/floorplan_parse.json'),
      JSON.stringify({ source_kind: 'raster', source_file: 'floor plan3.jpg' }),
    )
    writeFileSync(join(root, 'scripts/su_phases/surface_preview.svg'), '<svg>地面 1 块</svg>')
    writeFileSync(join(root, 'floor plan3.jpg'), Buffer.from('source-jpg'))
    vi.mocked(resolveTaskToolWorkingDirectory).mockReturnValue(root)

    const task: AgentTask = {
      ...baseTask(),
      status: 'completed',
      history: [
        {
          id: 'parse-1',
          kind: 'tool',
          title: 'toolman_floorplan_parse_pipeline',
          status: 'failed',
          retryCount: 0,
          input: { toolName: 'toolman_floorplan_parse_pipeline', argsJson: '{}' },
          output: { text: '{"status":"failed","stage":"import"}' },
        },
      ],
    }

    const blocks = buildTaskAssistantContentBlocks(task)
    const image = blocks.find((block) => block.type === 'image')
    expect(image?.type).toBe('image')
    if (image?.type === 'image') {
      expect(image.path).toBe(join(root, 'scripts/su_phases/surface_preview.svg'))
      expect(image.mimeType).toBe('image/svg+xml')
    }
  })

  it('shows the QA preview and the model capture when the run builds from an earlier import', () => {
    const root = mkdtempSync(join(tmpdir(), 'tm-chat-model-only-'))
    mkdirSync(join(root, 'scripts', 'su_phases'), { recursive: true })
    writeFileSync(join(root, 'scripts/su_phases/design_model_preview.svg'), '<svg>QA PASSED</svg>')
    vi.mocked(resolveTaskToolWorkingDirectory).mockReturnValue(root)
    const step = (id: string, toolName: string, text: string): AgentTask['history'][number] => ({
      id,
      kind: 'tool',
      title: toolName,
      status: 'completed',
      retryCount: 0,
      input: { toolName, argsJson: '{}' },
      output: { text },
    })

    const task: AgentTask = {
      ...baseTask(),
      status: 'completed',
      history: [
        step('exec-1', 'mcp__sketchup-mcp-server__execute_project_model', '{"status":"success"}'),
        step('cap-1', 'mcp__sketchup-mcp-server__capture_design', '{"status":"ok"}'),
      ],
    }

    const images = buildTaskAssistantContentBlocks(task).filter((block) => block.type === 'image')
    expect(images.map((block) => (block.type === 'image' ? block.path : ''))).toEqual([
      join(root, 'scripts/su_phases/design_model_preview.svg'),
    ])
  })
})
