import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  createInMemoryAgentTaskRepository,
  type InMemoryAgentTaskRepository,
} from './testing/in-memory-agent-task.repository'

const DEFAULT_WORKSPACE_ID = '00000000-0000-0000-0000-000000000002'
const DEFAULT_ASSISTANT_ID = '00000000-0000-0000-0000-000000000003'

const harness = vi.hoisted(() => ({
  tempUserData: '',
  workDir: '',
  repo: null as InMemoryAgentTaskRepository | null,
  reviewCalls: 0,
  projectRoot: '',
  script: [] as Array<{ name: string; arguments: string }>,
}))

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => {
      if (name === 'userData') return harness.tempUserData
      return join(harness.tempUserData, name)
    },
    getVersion: () => '0.2.0-test',
  },
  BrowserWindow: { getAllWindows: () => [] },
}))

vi.mock('@toolman/db', () => ({
  AgentTaskRepository: class {
    constructor() {
      if (!harness.repo) throw new Error('in-memory task repository not initialized')
      return harness.repo
    }
  },
}))

vi.mock('../../bootstrap/database', () => ({
  getDatabase: () => ({}),
}))

vi.mock('@toolman/model-gateway', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@toolman/model-gateway')>()
  return {
    ...actual,
    createModelGateway: () => ({
      chatComplete: async () => ({
        content: '',
        toolCalls: [{ id: 'probe', name: 'toolman_capability_probe', arguments: '{"ok":true}' }],
        usage: { total: 4, prompt: 2, completion: 2 },
      }),
      chatStream: async function* () {
        const next = harness.script.shift()
        if (!next) {
          yield { type: 'done', toolCalls: [], usage: { total: 3, prompt: 2, completion: 1 } }
          return
        }
        yield {
          type: 'done',
          toolCalls: [{ id: `call-${next.name}`, name: next.name, arguments: next.arguments }],
          usage: { total: 6, prompt: 3, completion: 3 },
        }
      },
    }),
  }
})

vi.mock('../provider.service', () => ({
  getProviderConfig: vi.fn(() => ({
    type: 'openai',
    baseUrl: 'http://localhost',
    apiKey: 'test',
  })),
  parseModelId: vi.fn(() => ({
    providerId: '00000000-0000-0000-0000-000000000004',
    model: 'gemma4:latest',
  })),
}))

vi.mock('../assistant.service', () => ({
  getAssistantRow: vi.fn((assistantId: string) => ({
    id: assistantId,
    workspaceId: DEFAULT_WORKSPACE_ID,
    modelId: '00000000-0000-0000-0000-000000000004:gemma4:latest',
    parametersJson: JSON.stringify({ workingDirectory: harness.workDir }),
  })),
}))

vi.mock('../mcp-server-config.service', () => ({
  getMcpServer: vi.fn((serverId: string) => ({
    id: serverId,
    enabled: true,
    type: 'builtin',
    builtinId: serverId,
  })),
  filterEnabledMcpServerIds: vi.fn((ids: string[]) => ids),
}))

vi.mock('../mcp-client-manager.service', () => ({
  getMcpClientState: vi.fn(() => null),
  ensureMcpServersConnected: vi.fn(async () => undefined),
}))

vi.mock('../workspace.service', () => ({
  getWorkspace: vi.fn(() => null),
}))

vi.mock('./resolve-models', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./resolve-models')>()
  return {
    ...actual,
    resolveTaskPlannerModelCandidates: () => ['00000000-0000-0000-0000-000000000004:gemma4:latest'],
  }
})

vi.mock('../tool-registry/resolve', () => ({
  resolveToolDefinitions: vi.fn(async () =>
    [
      'import_floorplan_to_model',
      'review_import_stages',
      'validate_import_source_constraints',
      'execute_project_model',
      'verify_scene_against_design_model',
      'review_model_against_import_source',
      'capture_design',
      'get_scene_info',
      'get_bridge_info',
      'organize_project_entities',
      'create_line',
      'push_pull',
    ].map((name) => ({
      type: 'function' as const,
      function: { name: `mcp__sketchup-mcp-server__${name}`, description: name, parameters: { type: 'object', properties: {} } },
    })),
  ),
}))

vi.mock('./executor/executor-helpers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./executor/executor-helpers')>()
  return {
    ...actual,
    buildToolContext: () => ({
      workingDirectory: harness.workDir,
      mcpServerIds: [],
    }),
  }
})

vi.mock('../tool-executor.service', () => ({
  executeToolCall: vi.fn(async (toolName: string) => {
    const short = toolName.includes('__') ? (toolName.split('__').pop() ?? toolName) : toolName
    const root = harness.projectRoot || harness.workDir
    const phase = join(root, 'scripts', 'su_phases')
    mkdirSync(phase, { recursive: true })
    if (short === 'import_floorplan_to_model') {
      writeFileSync(
        join(root, 'design_model.json'),
        JSON.stringify({
          walls: { w1: { source: { import_id: 'import_001' } } },
          openings: { d1: { type: 'door', source: { import_id: 'import_001' } } },
          spaces: { s1: { name: '客厅', footprint: [[0, 0], [4000, 0], [4000, 3000], [0, 3000]] } },
          metadata: { geometry_qa: { passed: true, status: 'passed' } },
        }),
      )
      return JSON.stringify({ status: 'imported', import_id: 'import_001' })
    }
    if (short === 'review_import_stages') {
      harness.reviewCalls += 1
      return JSON.stringify({
        status: harness.reviewCalls === 1 ? 'needs_review' : 'complete',
        overall_status: harness.reviewCalls === 1 ? 'needs_review' : 'complete',
      })
    }
    if (short === 'validate_import_source_constraints') {
      return JSON.stringify({ status: 'passed' })
    }
    if (short === 'execute_project_model') {
      return JSON.stringify({ status: 'success', scene_reconciliation: { status: 'passed' } })
    }
    if (short === 'verify_scene_against_design_model') {
      return JSON.stringify({ status: 'passed', missing: [], bbox_mismatch: [] })
    }
    if (short === 'capture_design') {
      const output = join(phase, 'model_capture.png')
      writeFileSync(output, 'png')
      return JSON.stringify({ status: 'ok', output_path: output })
    }
    if (short === 'organize_project_entities') {
      return JSON.stringify({ status: 'success' })
    }
    if (short === 'create_line' || short === 'push_pull' || short === 'get_scene_info') {
      return JSON.stringify({ status: 'ok', entity_id: 'floor-1', entity_ids: ['floor-1'] })
    }
    return JSON.stringify({ status: 'ok' })
  }),
}))

vi.mock('./agent-loop/recipe-tools', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./agent-loop/recipe-tools')>()
  return {
    ...actual,
    executeRecipeTool: async (
      task: Parameters<typeof actual.executeRecipeTool>[0],
      name: string,
      args: Record<string, unknown>,
      context: Parameters<typeof actual.executeRecipeTool>[3],
      options?: Parameters<typeof actual.executeRecipeTool>[4],
    ) => {
      if (name === actual.RECIPE_TOOL_NAMES.parse) {
        const { resolveTaskToolWorkingDirectory } = await import('./task-workspace.service')
        const root = resolveTaskToolWorkingDirectory(task) || harness.workDir
        harness.projectRoot = root
        const phase = join(root, 'scripts', 'su_phases')
        mkdirSync(phase, { recursive: true })
        writeFileSync(
          join(phase, 'floorplan_parse_report.md'),
          '# 识别报告\n墙 1 段，门 1 樘，房间客厅，净高 2500 mm。\n',
        )
        writeFileSync(join(phase, 'floorplan_wall_overlay.png'), 'png')
        writeFileSync(
          join(phase, 'source_interpretation.json'),
          JSON.stringify({
            needs_vision: false,
            modeling_allowed: true,
            walls: [{}, {}, {}, {}],
            rooms: [{ name: '客厅' }],
            openings: [{ type: 'door', id: 'd1' }],
            furniture: [],
            wall_face_pairing: { door_swing_arc_count: 1 },
          }),
        )
        return { result: JSON.stringify({ status: 'ok', report: 'scripts/su_phases/floorplan_parse_report.md' }) }
      }
      if (name === actual.RECIPE_TOOL_NAMES.floors) {
        return { result: JSON.stringify({ status: 'passed', floors_created: 1 }) }
      }
      return actual.executeRecipeTool(task, name, args, context, options)
    },
  }
})

describe('SketchUp agent loop integration', () => {
  beforeEach(() => {
    harness.repo = createInMemoryAgentTaskRepository()
    harness.tempUserData = mkdtempSync(join(tmpdir(), 'toolman-agent-loop-'))
    harness.workDir = mkdtempSync(join(tmpdir(), 'toolman-agent-work-'))
    harness.reviewCalls = 0
    harness.projectRoot = ''
    harness.script = []
  })

  afterEach(() => {
    rmSync(harness.tempUserData, { recursive: true, force: true })
    rmSync(harness.workDir, { recursive: true, force: true })
    harness.repo = null
  })

  it('keeps parsing until the gate passes, waits for confirm, then models and reconciles', async () => {
    const { createAgentTaskRecord, updateAgentTaskRecord } = await import('./store')
    const { runTaskOrchestrator } = await import('./orchestrator/orchestrator.service')

    const mcp = (name: string) => `mcp__sketchup-mcp-server__${name}`
    harness.script = [
      { name: 'toolman_floorplan_vector_parse', arguments: '{}' },
      { name: mcp('import_floorplan_to_model'), arguments: '{"project_path":"."}' },
      { name: mcp('review_import_stages'), arguments: '{"project_path":"."}' },
      { name: 'toolman_finish_task', arguments: '{"summary":"先验收"}' },
      { name: mcp('review_import_stages'), arguments: '{"project_path":"."}' },
      { name: mcp('validate_import_source_constraints'), arguments: '{"project_path":"."}' },
      {
        name: 'toolman_view_image',
        arguments: '{"path":"scripts/su_phases/floorplan_wall_overlay.png","purpose":"核对墙和门窗"}',
      },
      {
        name: 'toolman_correct_interpretation',
        arguments: '{"corrections":[{"op":"accept_issue","match":{"code":"furniture"},"note":"图上没有家具"}]}',
      },
      { name: 'toolman_finish_task', arguments: '{"summary":"识别完成，等待确认"}' },
    ]

    const parseTask = createAgentTaskRecord({
      workspaceId: DEFAULT_WORKSPACE_ID,
      assistantId: DEFAULT_ASSISTANT_ID,
      title: '解析图纸',
      goal: '解析这张平面图并写识别报告',
      plannerModelId: '00000000-0000-0000-0000-000000000004:gemma4:latest',
    })
    const parsed = await runTaskOrchestrator({ taskId: parseTask.id, workerId: 'integration-worker' })
    expect(parsed.history.some((step) => step.title === 'toolman_finish_task')).toBe(true)
    expect(parsed.status).toBe('completed')
    expect(parsed.metadata?.awaitingFloorplanConfirm).toBe(true)
    expect(parsed.history.filter((step) => step.title === 'review_import_stages').length).toBeGreaterThanOrEqual(2)

    harness.script = [
      { name: mcp('execute_project_model'), arguments: '{"project_path":"."}' },
      { name: 'toolman_wall_contour_floors', arguments: '{}' },
      { name: mcp('organize_project_entities'), arguments: '{"project_path":"."}' },
      { name: mcp('get_scene_info'), arguments: '{}' },
      { name: mcp('review_model_against_import_source'), arguments: '{"project_path":"."}' },
      { name: mcp('verify_scene_against_design_model'), arguments: '{"project_path":"."}' },
      { name: mcp('capture_design'), arguments: '{"output_path":"scripts/su_phases/model_capture.png"}' },
      {
        name: 'toolman_view_image',
        arguments: '{"path":"scripts/su_phases/model_capture.png","purpose":"核对落模"}',
      },
      { name: 'toolman_finish_task', arguments: '{"summary":"落模完成"}' },
    ]
    updateAgentTaskRecord(parsed.id, {
      status: 'pending',
      goal: '按解析结果建模',
      title: '按解析结果建模',
      metadata: { ...parsed.metadata, awaitingFloorplanConfirm: false, floorplanConfirmed: true },
    })
    const modeled = await runTaskOrchestrator({ taskId: parsed.id, workerId: 'integration-worker' })
    expect(modeled.status).toBe('completed')
    expect(modeled.metadata?.awaitingFloorplanConfirm).not.toBe(true)
    expect(modeled.history.some((step) => step.title === 'verify_scene_against_design_model')).toBe(true)
    expect(modeled.metadata?.floorplanModelVisionReviewed).toBe(true)
  })
})
