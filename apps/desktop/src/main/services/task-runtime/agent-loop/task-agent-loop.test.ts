import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { AgentTask } from '@toolman/shared'

const harness = vi.hoisted(() => ({
  task: null as AgentTask | null,
  updates: [] as Array<Partial<AgentTask>>,
  root: '',
}))

vi.mock('../../agent-generation/stream-completion', () => ({
  getModelGateway: () => ({
    chatComplete: vi.fn(async () => ({
      content: '',
      toolCalls: [{ id: 'probe', name: 'toolman_capability_probe', arguments: '{"ok":true}' }],
    })),
    chatStream: async function* () {
      yield { type: 'done', toolCalls: [] }
    },
  }),
}))

vi.mock('../../agent-generation/headless-tool-loop', () => ({
  runHeadlessToolLoop: vi.fn(async (options: {
    executeTool: (call: { id: string; name: string; arguments: string }, round: number) => Promise<{ result: string }>
    shouldContinue?: () => boolean
  }) => {
    await options.executeTool(
      { id: 'c1', name: 'toolman_read_design_model', arguments: '{}' },
      0,
    )
    if (options.shouldContinue && !options.shouldContinue()) {
      return { rounds: 1, hitRoundLimit: false, finalText: '', stopped: true }
    }
    return { rounds: 1, hitRoundLimit: false, finalText: 'done', stopped: false }
  }),
}))

vi.mock('../../provider.service', () => ({
  getProviderConfig: () => ({ type: 'openai', baseUrl: 'http://local', apiKey: 'x' }),
  parseModelId: () => ({ providerId: 'openai', model: 'test' }),
}))

vi.mock('../../assistant.service', () => ({
  getAssistantRow: () => null,
}))

vi.mock('../../agent-runtime', () => ({
  parseAssistantRuntime: () => ({
    mcpServerIds: [],
    maxTokens: 2048,
    autonomousMode: true,
    toolContext: { environmentVariables: '' },
  }),
}))

vi.mock('../../tool-registry/resolve', () => ({
  resolveToolDefinitions: vi.fn(async () => []),
}))

vi.mock('../../tool-executor.service', () => ({
  executeToolCall: vi.fn(async () => '{"status":"ok"}'),
}))

vi.mock('../resolve-models', () => ({
  resolveTaskPlannerModelCandidates: () => ['openai:test'],
  resolveTaskExecutorModelId: () => 'openai:test',
}))

vi.mock('../task-workspace.service', () => ({
  resolveTaskToolWorkingDirectory: () => harness.root || mkdtempSync(join(tmpdir(), 'tm-loop-')),
  getTaskWorkspacePaths: () => ({ taskRoot: mkdtempSync(join(tmpdir(), 'tm-loop-root-')) }),
}))

vi.mock('../store', () => ({
  getAgentTask: () => harness.task,
  tryAcquireAgentTaskLock: () => true,
  releaseAgentTaskLock: () => undefined,
  updateAgentTaskRecord: (_id: string, patch: Partial<AgentTask>) => {
    harness.task = { ...(harness.task as AgentTask), ...patch, updatedAt: Date.now() }
    harness.updates.push(patch)
    return harness.task
  },
}))

vi.mock('../executor/executor-helpers', () => ({
  buildToolContext: () => ({ workingDirectory: harness.root || '/tmp', mcpServerIds: [] }),
  failTask: (task: AgentTask, reason: string) => {
    harness.task = { ...task, status: 'failed', metadata: { ...task.metadata, orchestratorFailureReason: reason } }
    return harness.task
  },
}))

vi.mock('../task-event.service', () => ({
  emitTaskFinished: vi.fn(),
  emitTaskReflection: vi.fn(),
  emitTaskStepStarted: vi.fn(),
  emitTaskToolFinished: vi.fn(),
  emitTaskToolStarted: vi.fn(),
}))

vi.mock('../artifact.service', () => ({
  registerTaskArtifact: vi.fn(),
}))

vi.mock('./recipe-tools', async () => {
  const actual = await vi.importActual<typeof import('./recipe-tools')>('./recipe-tools')
  return {
    ...actual,
    executeRecipeTool: vi.fn(async (_task: unknown, name: string) =>
      name === 'toolman_wall_contour_floors'
        ? { result: '{"status":"passed","floors_created":1}' }
        : { result: '{"status":"ok","counts":{"walls":1}}' },
    ),
  }
})

vi.mock('./completion-gate', () => ({
  evaluateCompletionGate: vi.fn(() => ({ ok: false, gaps: ['还没有复核'], awaitingConfirm: false })),
}))

import { runHeadlessToolLoop } from '../../agent-generation/headless-tool-loop'
import { emitTaskReflection } from '../task-event.service'
import { executeToolCall } from '../../tool-executor.service'
import { resolveToolDefinitions } from '../../tool-registry/resolve'
import { evaluateCompletionGate } from './completion-gate'
import {
  looksLikeBridgeInfrastructureFailure,
  maxRoundsFor,
  repeatedFailedCall,
  resolveChosenToolName,
  runTaskAgentLoop,
  toolsForStage,
} from './task-agent-loop'

function baseTask(): AgentTask {
  return {
    id: '550e8400-e29b-41d4-a716-446655440013',
    workspaceId: '00000000-0000-0000-0000-000000000002',
    title: '解析图纸',
    goal: '解析这张平面图',
    status: 'pending',
    retryCount: 0,
    history: [],
    budget: {
      preset: 'local',
      maxPlannerTokens: 8000,
      maxExecutorTokensPerStep: 4000,
      maxReflectionTokens: 4000,
      maxTotalTokens: 120_000,
      maxSteps: 32,
      used: { planner: 0, executor: 0, reflection: 0, total: 0 },
    },
    metadata: {},
    createdAt: Date.now(),
    updatedAt: Date.now(),
    plannerModelId: 'openai:test',
  }
}

describe('task agent loop', () => {
  beforeEach(() => {
    harness.task = baseTask()
    harness.updates = []
    vi.mocked(evaluateCompletionGate).mockReset()
    vi.mocked(evaluateCompletionGate).mockReturnValue({ ok: false, gaps: ['还没有复核'], awaitingConfirm: false })
  })

  it('caps local tasks so a stalled loop cannot run for hundreds of rounds', () => {
    expect(maxRoundsFor(baseTask())).toBeLessThanOrEqual(20)
    expect(maxRoundsFor(baseTask())).toBeGreaterThanOrEqual(12)
  })

  it('recognizes SketchUp bridge outages that more LLM rounds cannot fix', () => {
    expect(
      looksLikeBridgeInfrastructureFailure(
        'Project execution failed: Failed to connect after 3 attempts: [Errno 61] Connection refused',
      ),
    ).toBe(true)
    expect(looksLikeBridgeInfrastructureFailure('{"status":"success"}')).toBe(false)
  })

  it('stops after two model-pipeline failures even when arguments differ', () => {
    const failed = (id: string, args: string): AgentTask['history'][number] => ({
      id,
      kind: 'tool',
      title: 'toolman_floorplan_model_pipeline',
      status: 'failed',
      retryCount: 0,
      input: { toolName: 'toolman_floorplan_model_pipeline', argsJson: args },
      output: { text: '{"status":"failed"}' },
    })
    expect(repeatedFailedCall([failed('1', '{}')], 'toolman_floorplan_model_pipeline', '{}')).toBeNull()
    expect(
      repeatedFailedCall(
        [failed('1', '{}'), failed('2', '{"force_rebuild":true}')],
        'toolman_floorplan_model_pipeline',
        '{}',
      ),
    ).toContain('失败 2 次')
  })

  it('stalls immediately when execute_project_model hits a bridge outage', async () => {
    harness.task = {
      ...baseTask(),
      title: '按解析结果建模',
      goal: '按解析结果建模',
    }
    vi.mocked(resolveToolDefinitions).mockResolvedValueOnce([
      {
        type: 'function',
        function: {
          name: 'mcp__sketchup-mcp-server__execute_project_model',
          description: 'execute',
          parameters: { type: 'object', properties: {} },
        },
      },
    ] as never)
    vi.mocked(executeToolCall).mockResolvedValue(
      JSON.stringify({
        status: 'error',
        message: 'Project execution failed: Failed to connect after 3 attempts: [Errno 61] Connection refused',
      }),
    )
    vi.mocked(runHeadlessToolLoop).mockImplementationOnce(async (options) => {
      const out = await options.executeTool(
        { id: 'e1', name: 'mcp__sketchup-mcp-server__execute_project_model', arguments: '{}' },
        0,
      )
      expect(out.result).toMatch(/Connection refused|Failed to connect/i)
      expect(options.shouldContinue?.()).toBe(false)
      return { rounds: 1, hitRoundLimit: false, finalText: '', stopped: true }
    })
    const result = await runTaskAgentLoop(harness.task.id)
    expect(result.status).toBe('failed')
  })

  it('persists each tool call as a completed step and fails when the gate stays open', async () => {
    const result = await runTaskAgentLoop(harness.task!.id)
    expect(result.status).toBe('failed')
    expect(harness.task?.history.some((step) => step.title === 'toolman_read_design_model')).toBe(true)
    expect(String(harness.task?.metadata?.orchestratorFailureReason ?? result.metadata?.orchestratorFailureReason)).toContain('缺口')
  })

  it('does not execute toolman_read_design_model again while design_model is unchanged', async () => {
    harness.root = mkdtempSync(join(tmpdir(), 'tm-loop-read-'))
    writeFileSync(join(harness.root, 'design_model.json'), JSON.stringify({ walls: {} }))
    vi.mocked(runHeadlessToolLoop).mockImplementationOnce(async (options) => {
      const first = await options.executeTool(
        { id: 'c1', name: 'toolman_read_design_model', arguments: '{"section":"metadata"}' },
        0,
      )
      const second = await options.executeTool(
        { id: 'c2', name: 'toolman_read_design_model', arguments: '{"section":"walls"}' },
        1,
      )
      expect(first.result).not.toContain('"reused":true')
      expect(second.result).toContain('"reused":true')
      return { rounds: 2, hitRoundLimit: false, finalText: '', stopped: true }
    })
    await runTaskAgentLoop(harness.task!.id)
    const texts = (harness.task?.history ?? [])
      .filter((step) => step.title === 'toolman_read_design_model')
      .map((step) => (step.output && typeof step.output === 'object' && 'text' in step.output ? String(step.output.text) : ''))
    expect(texts.filter((text) => !text.includes('"reused":true'))).toHaveLength(1)
    expect(texts.filter((text) => text.includes('"reused":true'))).toHaveLength(1)
    harness.root = ''
  })

  it('stops a parse when finish is refused twice with the same gaps', async () => {
    harness.task = {
      ...baseTask(),
      metadata: { floorplanVisionReviewed: true },
      history: [
        {
          id: 'view-1',
          kind: 'tool',
          title: 'toolman_view_image',
          status: 'completed',
          retryCount: 0,
          input: { toolName: 'toolman_view_image', argsJson: '{"path":"scripts/su_phases/floorplan_wall_overlay.png"}' },
          output: { text: '{"status":"ok"}' },
        },
      ],
    }
    vi.mocked(runHeadlessToolLoop).mockImplementationOnce(async (options) => {
      await options.executeTool({ id: 'f1', name: 'toolman_finish_task', arguments: '{"summary":"先结束"}' }, 0)
      if (options.shouldContinue && !options.shouldContinue()) {
        return { rounds: 1, hitRoundLimit: false, finalText: '', stopped: true }
      }
      await options.executeTool({ id: 'f2', name: 'toolman_finish_task', arguments: '{"summary":"再结束"}' }, 1)
      expect(options.shouldContinue?.()).toBe(false)
      return { rounds: 2, hitRoundLimit: false, finalText: '', stopped: true }
    })
    const result = await runTaskAgentLoop(harness.task.id)
    // Stalled finish with remaining gaps must fail — not fake parse confirmation.
    expect(result.status).toBe('failed')
    expect(result.metadata?.completionGate).toMatchObject({ ok: false })
    expect(JSON.stringify(result.metadata?.completionGate)).toContain('还没有复核')
  })

  it('waits for confirmation without a model round when the gate is already closed', async () => {
    vi.mocked(runHeadlessToolLoop).mockClear()
    vi.mocked(evaluateCompletionGate).mockReturnValue({ ok: true, gaps: [], awaitingConfirm: true })
    const result = await runTaskAgentLoop(harness.task!.id)
    expect(result.status).toBe('completed')
    expect(result.metadata?.awaitingFloorplanConfirm).toBe(true)
    expect(result.metadata?.floorplanConfirmation).toMatchObject({ pending: [] })
    expect(emitTaskReflection).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ verdict: 'pass', summary: expect.stringContaining('识别完成') }),
    )
    expect(harness.task?.history ?? []).toEqual([])
    expect(runHeadlessToolLoop).not.toHaveBeenCalled()
  })

  it('runs the model pipeline before asking the model to repair gaps', async () => {
    harness.root = mkdtempSync(join(tmpdir(), 'tm-loop-model-'))
    harness.task = { ...baseTask(), title: '继续落模', goal: '继续落模', workspaceRoot: harness.root }
    writeFileSync(
      join(harness.root, 'design_model.json'),
      JSON.stringify({
        walls: {
          wall_s: { path: [[0, 0, 0], [4000, 0, 0]], thickness: 200, alignment: 'center' },
          wall_e: { path: [[4000, 0, 0], [4000, 3000, 0]], thickness: 200, alignment: 'center' },
          wall_n: { path: [[4000, 3000, 0], [0, 3000, 0]], thickness: 200, alignment: 'center' },
          wall_w: { path: [[0, 3000, 0], [0, 0, 0]], thickness: 200, alignment: 'center' },
        },
        spaces: {
          space_001: { name: '客厅', footprint: [[0, 0, 0], [4000, 0, 0], [4000, 3000, 0], [0, 3000, 0]] },
        },
      }),
    )
    vi.mocked(resolveToolDefinitions).mockResolvedValueOnce(
      ['execute_project_model', 'verify_scene_against_design_model', 'capture_design', 'organize_project_entities'].map(
        (name) => ({ type: 'function' as const, function: { name: `mcp__sketchup-mcp-server__${name}`, description: '', parameters: {} } }),
      ),
    )
    vi.mocked(runHeadlessToolLoop).mockClear()
    await runTaskAgentLoop(harness.task.id)
    const titles = harness.task?.history.map((step) => step.title) ?? []
    expect(titles).toContain('toolman_floorplan_model_pipeline')
    expect(runHeadlessToolLoop).toHaveBeenCalled()
    const offered = vi.mocked(runHeadlessToolLoop).mock.calls[0]?.[0]?.tools?.map((tool) => tool.function.name) ?? []
    expect(offered).toContain('mcp__sketchup-mcp-server__execute_project_model')
    expect(offered).toContain('toolman_floorplan_model_pipeline')
    expect(existsSync(join(harness.root, '.toolman/su/modeling_confirmation.json'))).toBe(true)
    harness.root = ''
  })

  it('lets parse and model stages choose scripts and SketchUp tools', () => {
    const def = (name: string) => ({ type: 'function' as const, function: { name, description: '', parameters: {} } })
    const tools = [
      def('toolman_floorplan_parse_pipeline'),
      def('toolman_write_vision_geometry'),
      def('toolman_floorplan_vector_parse'),
      def('toolman_view_image'),
      def('fs_list'),
      def('toolman_finish_task'),
      def('mcp__sketchup-mcp-server__review_import_stages'),
      def('mcp__sketchup-mcp-server__query_entities'),
      def('mcp__sketchup-mcp-server__capture_design'),
      def('mcp__sketchup-mcp-server__execute_project_model'),
      def('mcp__sketchup-mcp-server__create_wall'),
      def('bash'),
      def('fs_read'),
      def('fs_write'),
    ]
    const parse = toolsForStage('parse', tools).map((tool) => tool.function.name)
    expect(parse).toContain('bash')
    expect(parse).toContain('fs_write')
    expect(parse).toContain('mcp__sketchup-mcp-server__create_wall')
    expect(parse).not.toContain('mcp__sketchup-mcp-server__execute_project_model')
    expect(parse).not.toContain('mcp__sketchup-mcp-server__capture_design')
    const model = toolsForStage('model', [...tools, def('mcp__sketchup-mcp-server__boolean_operation')]).map((tool) => tool.function.name)
    expect(model).toContain('bash')
    expect(model).toContain('toolman_floorplan_parse_pipeline')
    expect(model).toContain('mcp__sketchup-mcp-server__create_wall')
    expect(model).toContain('mcp__sketchup-mcp-server__boolean_operation')
    expect(
      toolsForStage('model', [...tools, def('mcp__sketchup-mcp-server__import_project_component_asset')]).map(
        (tool) => tool.function.name,
      ),
    ).toContain('mcp__sketchup-mcp-server__import_project_component_asset')
    expect(toolsForStage('model', [...tools, def('mcp__sketchup-mcp-server__create_box')]).map((tool) => tool.function.name)).toContain(
      'mcp__sketchup-mcp-server__create_box',
    )
    expect(toolsForStage('model', [...tools, def('mcp__sketchup-mcp-server__create_stairs')]).map((tool) => tool.function.name)).not.toContain(
      'mcp__sketchup-mcp-server__create_stairs',
    )
    const edit = toolsForStage('edit', [
      ...tools,
      def('mcp__sketchup-mcp-server__create_box'),
      def('mcp__sketchup-mcp-server__create_stairs'),
      def('mcp__sketchup-mcp-server__create_rectangular_room'),
    ]).map((tool) => tool.function.name)
    expect(edit).not.toContain('bash')
    expect(edit).toContain('mcp__sketchup-mcp-server__execute_project_model')
    expect(edit).toContain('mcp__sketchup-mcp-server__create_box')
    expect(edit).toContain('mcp__sketchup-mcp-server__create_stairs')
    expect(edit).toContain('mcp__sketchup-mcp-server__create_rectangular_room')
    expect(edit).toContain('fs_read')
    expect(parse).not.toContain('mcp__sketchup-mcp-server__execute_project_model')
    const withCorrect = [...tools, def('toolman_correct_interpretation')]
    expect(toolsForStage('parse', withCorrect).map((tool) => tool.function.name)).toContain('toolman_correct_interpretation')
    expect(toolsForStage('model', withCorrect).map((tool) => tool.function.name)).toContain(
      'toolman_correct_interpretation',
    )
  })

  it('stops repeating the same failed tool call', () => {
    const failed = (id: string) => ({
      id,
      kind: 'tool' as const,
      title: 'repair',
      status: 'failed' as const,
      retryCount: 0,
      input: { toolName: 'mcp__sketchup-mcp-server__repair_imported_boundary_coverage', argsJson: '{}' },
    })
    expect(repeatedFailedCall([failed('1')], 'mcp__sketchup-mcp-server__repair_imported_boundary_coverage', '{}')).toBeNull()
    expect(repeatedFailedCall([failed('1'), failed('2')], 'mcp__sketchup-mcp-server__repair_imported_boundary_coverage', '{}')).toContain('失败 2 次')
  })

  it('runs the SketchUp tool the model named without the mcp prefix', () => {
    const tools = [
      { type: 'function' as const, function: { name: 'toolman_view_image', description: '', parameters: {} } },
      {
        type: 'function' as const,
        function: { name: 'mcp__sketchup-mcp-server__repair_imported_boundary_coverage', description: '', parameters: {} },
      },
    ]
    expect(resolveChosenToolName('toolman_view_image', tools)).toBe('toolman_view_image')
    expect(resolveChosenToolName('toolman_repair_imported_boundary_coverage', tools)).toBe(
      'mcp__sketchup-mcp-server__repair_imported_boundary_coverage',
    )
    expect(resolveChosenToolName('repair_imported_boundary_coverage', tools)).toBe(
      'mcp__sketchup-mcp-server__repair_imported_boundary_coverage',
    )
  })
})
