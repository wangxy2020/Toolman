import { existsSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ProviderError } from '@toolman/model-gateway'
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
  emitTaskPaused: vi.fn(),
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
  evaluateCompletionGate: vi.fn(() => ({ ok: false, gaps: ['还没有复核'] })),
}))

import { runHeadlessToolLoop } from '../../agent-generation/headless-tool-loop'
import { emitTaskReflection } from '../task-event.service'
import { registerTaskArtifact } from '../artifact.service'
import { executeToolCall } from '../../tool-executor.service'
import { resolveToolDefinitions } from '../../tool-registry/resolve'
import { evaluateCompletionGate } from './completion-gate'
import {
  looksLikeBridgeInfrastructureFailure,
  maxRoundsFor,
  destructiveCleanExecute,
  executeBuiltNothing,
  repeatedFailedCall,
  resolveChosenToolName,
  LOAD_TOOLS_NAME,
  binaryReadNotice,
  resolveLoadToolNames,
  runTaskAgentLoop,
  agentTools,
  toolsToSend,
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
    vi.mocked(evaluateCompletionGate).mockReturnValue({ ok: false, gaps: ['还没有复核'] })
  })

  it('caps local tasks so a stalled loop cannot run for hundreds of rounds', () => {
    expect(maxRoundsFor(baseTask())).toBeLessThanOrEqual(20)
    expect(maxRoundsFor(baseTask())).toBeGreaterThanOrEqual(12)
  })

  it('pauses instead of failing when the round limit runs out', async () => {
    vi.mocked(runHeadlessToolLoop).mockImplementationOnce(async () => ({
      rounds: 20,
      hitRoundLimit: true,
      finalText: '',
      stopped: false,
    }))
    const result = await runTaskAgentLoop(harness.task!.id)
    expect(result.status).toBe('paused')
    expect(result.metadata?.pausedFromStatus).toBe('executing')
    expect(String(result.metadata?.roundLimitPause)).toContain('继续')
  })

  it('keeps a task paused when the pause aborts the model stream', async () => {
    vi.mocked(runHeadlessToolLoop).mockImplementationOnce(async () => {
      harness.task = { ...(harness.task as AgentTask), status: 'paused' }
      throw new ProviderError('任务已取消')
    })
    const result = await runTaskAgentLoop(harness.task!.id)
    expect(result.status).toBe('paused')
  })

  it('counts the token cap per user turn', async () => {
    harness.task = {
      ...baseTask(),
      budget: { ...baseTask().budget, used: { planner: 0, executor: 500_000, reflection: 0, total: 500_000 } },
      metadata: { turnTokenBaseline: 500_000 },
    }
    vi.mocked(runHeadlessToolLoop).mockClear()
    await runTaskAgentLoop(harness.task.id)
    expect(runHeadlessToolLoop).toHaveBeenCalled()
    expect(harness.task?.metadata?.orchestratorFailureReason ?? '').not.toContain('Token 预算')
  })

  it('recognizes SketchUp bridge outages that more LLM rounds cannot fix', () => {
    expect(
      looksLikeBridgeInfrastructureFailure(
        'Project execution failed: Failed to connect after 3 attempts: [Errno 61] Connection refused',
      ),
    ).toBe(true)
    expect(looksLikeBridgeInfrastructureFailure('{"status":"success"}')).toBe(false)
  })

  it('blocks a second clean execute when the scene is only missing floors and ceilings', () => {
    const done = (id: string, toolName: string, text: string): AgentTask['history'][number] => ({
      id,
      kind: 'tool',
      title: toolName,
      status: 'completed',
      retryCount: 0,
      input: { toolName, argsJson: '{}' },
      output: { text },
    })
    const history = [
      done('1', 'mcp__sketchup-mcp-server__execute_project_model', '{"status":"success"}'),
      done(
        '2',
        'mcp__sketchup-mcp-server__verify_scene_against_design_model',
        '{"status":"failed","missing":[{"name":"地面_*"},{"name":"吊顶_*"}]}',
      ),
    ]
    expect(
      destructiveCleanExecute(history, 'mcp__sketchup-mcp-server__execute_project_model', '{"clean_before_execute":true}'),
    ).toContain('地面、天花和分组随之删除')
    expect(
      destructiveCleanExecute(history, 'mcp__sketchup-mcp-server__execute_project_model', '{"clean_before_execute":false}'),
    ).toBeNull()
  })

  it('flags an execute that wrote no walls', () => {
    const name = 'mcp__sketchup-mcp-server__execute_project_model'
    expect(executeBuiltNothing(name, '{"status":"success","geometry_qa":{"raw_count":0}}')).toContain('没有写入任何墙')
    expect(executeBuiltNothing(name, '{"status":"success","geometry_qa":{"raw_count":26}}')).toBeNull()
    expect(executeBuiltNothing('mcp__sketchup-mcp-server__get_scene_info', '{"status":"success","raw_count":0}')).toBeNull()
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

  it('tells a text answer about open items once, then accepts the second text answer', async () => {
    vi.mocked(runHeadlessToolLoop).mockClear()
    const result = await runTaskAgentLoop(harness.task!.id)
    expect(runHeadlessToolLoop).toHaveBeenCalledTimes(2)
    const second = vi.mocked(runHeadlessToolLoop).mock.calls[1]![0].messages
    expect(String(second.at(-1)?.content)).toContain('你用文字回复了')
    expect(result.status).toBe('completed')
    expect(harness.task?.history.some((step) => step.title === 'toolman_read_design_model')).toBe(true)
    expect(result.metadata?.finishOverride).toMatchObject({ gaps: ['还没有复核'] })
  })

  it('finishes with open items only when the model gives a reason', async () => {
    vi.mocked(runHeadlessToolLoop).mockImplementationOnce(async (options) => {
      const blocked = await options.executeTool({ id: 'f1', name: 'toolman_finish_task', arguments: '{"summary":"好了"}' }, 0)
      expect(blocked.result).toContain('"status":"blocked"')
      const done = await options.executeTool(
        {
          id: 'f2',
          name: 'toolman_finish_task',
          arguments: JSON.stringify({ summary: '已解析', open_items_reason: '用户只要解析' }),
        },
        1,
      )
      expect(done.result).toContain('"status":"finished"')
      return { rounds: 2, hitRoundLimit: false, finalText: '', stopped: true }
    })
    const result = await runTaskAgentLoop(harness.task!.id)
    expect(result.status).toBe('completed')
    expect(result.metadata?.finishOverride).toMatchObject({ reason: '用户只要解析', gaps: ['还没有复核'] })
    expect(result.metadata?.agentNarration).toBe('已解析')
  })

  it('runs every toolman_read_design_model call, including another section of an unchanged model', async () => {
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
      expect(second.result).not.toContain('"reused":true')
      return { rounds: 2, hitRoundLimit: false, finalText: '', stopped: true }
    })
    await runTaskAgentLoop(harness.task!.id)
    const texts = (harness.task?.history ?? [])
      .filter((step) => step.title === 'toolman_read_design_model')
      .map((step) => (step.output && typeof step.output === 'object' && 'text' in step.output ? String(step.output.text) : ''))
    expect(texts).toHaveLength(2)
    expect(texts.some((text) => text.includes('"reused":true'))).toBe(false)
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

  it('fails an edit request whose loop the program had to stop, saying no edit was made', async () => {
    harness.task = { ...baseTask(), title: '吊顶分组', goal: '将结构群组中的几个吊顶再创建成二级群组' }
    vi.mocked(evaluateCompletionGate).mockReturnValue({ ok: true, gaps: [] } as never)
    const query = 'mcp__sketchup-mcp-server__query_entities'
    vi.mocked(resolveToolDefinitions).mockResolvedValueOnce([
      { type: 'function', function: { name: query, description: 'q', parameters: { type: 'object', properties: {} } } },
    ] as never)
    vi.mocked(executeToolCall).mockResolvedValue('{"status":"success","entities":[]}')
    vi.mocked(runHeadlessToolLoop).mockImplementationOnce(async (options) => {
      for (let round = 0; round < 20; round += 1) {
        const call = { id: `q${round}`, name: query, arguments: '{"entity_type":"face","name_contains":"ceiling"}' }
        options.onModelTurn?.({ toolCalls: [call] } as never)
        await options.executeTool(call, round)
        if (options.shouldContinue && !options.shouldContinue()) break
      }
      return { rounds: 20, hitRoundLimit: false, finalText: '', stopped: true }
    })
    const result = await runTaskAgentLoop(harness.task.id)
    expect(result.status).toBe('failed')
    expect(String(result.metadata?.orchestratorFailureReason)).toContain('本次没有执行任何修改操作')
  })

  it('fails when the model never answers, even with no floorplan gaps', async () => {
    harness.task = { ...baseTask(), title: '墙分组', goal: '在 01_结构群组里，把墙模型创建成二级群组，命名为 013_墙' }
    vi.mocked(evaluateCompletionGate).mockReturnValue({ ok: true, gaps: [] } as never)
    vi.mocked(runHeadlessToolLoop).mockImplementationOnce(async () => {
      throw new ProviderError('模型长时间没有返回，已停止本轮', true)
    })
    const result = await runTaskAgentLoop(harness.task.id)
    expect(result.status).toBe('failed')
    const reason = String(result.metadata?.orchestratorFailureReason)
    expect(reason).toContain('模型长时间没有返回')
    expect(reason).toContain('本次没有执行任何修改操作')
  })

  it('does not attach previews left in the workspace by an earlier parse', async () => {
    harness.root = mkdtempSync(join(tmpdir(), 'tm-loop-stale-'))
    const overlay = join(harness.root, 'scripts/su_phases/floorplan_wall_overlay.png')
    mkdirSync(join(harness.root, 'scripts/su_phases'), { recursive: true })
    writeFileSync(overlay, 'png')
    const old = new Date(Date.now() - 3_600_000)
    utimesSync(overlay, old, old)
    harness.task = { ...baseTask(), title: '删除构件', goal: '删除模型里的沙发' }
    vi.mocked(evaluateCompletionGate).mockReturnValue({ ok: true, gaps: [] } as never)
    vi.mocked(registerTaskArtifact).mockClear()
    vi.mocked(runHeadlessToolLoop).mockImplementationOnce(async (options) => {
      await options.executeTool({ id: 'f1', name: 'toolman_finish_task', arguments: '{"summary":"已删除"}' }, 0)
      return { rounds: 1, hitRoundLimit: false, finalText: '', stopped: true }
    })
    const result = await runTaskAgentLoop(harness.task.id)
    expect(result.status).toBe('completed')
    expect(registerTaskArtifact).not.toHaveBeenCalled()
    harness.root = ''
  })

  it('waits for the user when the model asks for confirmation', async () => {
    vi.mocked(evaluateCompletionGate).mockReturnValue({ ok: true, gaps: [] })
    vi.mocked(runHeadlessToolLoop).mockImplementationOnce(async (options) => {
      await options.executeTool(
        { id: 'f1', name: 'toolman_finish_task', arguments: '{"summary":"请确认识别结果","awaiting_confirmation":true}' },
        0,
      )
      return { rounds: 1, hitRoundLimit: false, finalText: '', stopped: true }
    })
    const result = await runTaskAgentLoop(harness.task!.id)
    expect(result.status).toBe('completed')
    expect(result.metadata?.awaitingFloorplanConfirm).toBe(true)
    expect(result.metadata?.floorplanConfirmation).toMatchObject({ pending: [] })
    expect(emitTaskReflection).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ verdict: 'pass', summary: expect.stringContaining('识别完成') }),
    )
  })

  it('asks the model before any floorplan pipeline runs', async () => {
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
    expect(titles).not.toContain('toolman_floorplan_model_pipeline')
    expect(runHeadlessToolLoop).toHaveBeenCalled()
    const offered = vi.mocked(runHeadlessToolLoop).mock.calls[0]?.[0]?.tools?.map((tool) => tool.function.name) ?? []
    expect(offered).toContain('mcp__sketchup-mcp-server__execute_project_model')
    expect(offered).toContain('toolman_floorplan_model_pipeline')
    expect(existsSync(join(harness.root, '.toolman/su/modeling_confirmation.json'))).toBe(false)
    harness.root = ''
  })

  it('offers every tool for every request', () => {
    const def = (name: string) => ({ type: 'function' as const, function: { name, description: '', parameters: {} } })
    const tools = [
      def('toolman_floorplan_parse_pipeline'),
      def('toolman_finish_task'),
      def('mcp__sketchup-mcp-server__execute_project_model'),
      def('mcp__sketchup-mcp-server__create_box'),
      def('mcp__sketchup-mcp-server__create_rectangular_room'),
      def('bash'),
      def('fs_read'),
    ]
    expect(agentTools(tools).map((tool) => tool.function.name).sort()).toEqual(
      tools.map((tool) => tool.function.name).sort(),
    )
  })

  it('sends scene tools in full, floorplan tools only while floorplan work is open, and lists the rest', () => {
    const def = (name: string, description = '') => ({
      type: 'function' as const,
      function: { name, description, parameters: {} },
    })
    const allowed = [
      def('toolman_finish_task'),
      def('toolman_floorplan_parse_pipeline'),
      def('bash'),
      def('mcp__sketchup-mcp-server__create_group'),
      def('mcp__sketchup-mcp-server__apply_material'),
      def('mcp__sketchup-mcp-server__execute_project_model'),
      def('mcp__sketchup-mcp-server__search_warehouse', '在 3D Warehouse 搜索模型。返回结果列表'),
    ]
    const names = (tools: ReturnType<typeof toolsToSend>) => tools.map((tool) => tool.function.name)
    const first = toolsToSend(allowed, new Set())
    expect(names(first)).toEqual([
      'toolman_finish_task',
      'mcp__sketchup-mcp-server__create_group',
      'mcp__sketchup-mcp-server__apply_material',
      LOAD_TOOLS_NAME,
    ])
    expect(first.at(-1)!.function.description).toContain('search_warehouse')
    expect(first.at(-1)!.function.description).toContain('toolman_floorplan_parse_pipeline')
    const fp = toolsToSend(allowed, new Set(), true)
    expect(names(fp)).toEqual([
      'toolman_finish_task',
      'toolman_floorplan_parse_pipeline',
      'mcp__sketchup-mcp-server__create_group',
      'mcp__sketchup-mcp-server__apply_material',
      'mcp__sketchup-mcp-server__execute_project_model',
      LOAD_TOOLS_NAME,
    ])
    expect(fp.at(-1)!.function.description).toContain('bash')

    const { loaded, unknown } = resolveLoadToolNames(['search_warehouse', 'nope'], allowed)
    expect(loaded).toEqual(['mcp__sketchup-mcp-server__search_warehouse'])
    expect(unknown).toEqual(['nope'])
    const after = toolsToSend(allowed, new Set(loaded))
    expect(names(after)).toContain('mcp__sketchup-mcp-server__search_warehouse')
    expect(after.at(-1)!.function.description).not.toContain('search_warehouse')
  })

  it('keeps floorplan pipeline tools resident only when the SketchUp MCP toolset is available', () => {
    const def = (name: string, description = '') => ({
      type: 'function' as const,
      function: { name, description, parameters: {} },
    })
    const localFloorplan = [
      def('toolman_floorplan_parse_pipeline'),
      def('toolman_floorplan_model_pipeline'),
      def('toolman_read_design_model'),
      def('toolman_correct_interpretation'),
    ]
    const names = (tools: ReturnType<typeof toolsToSend>) => tools.map((tool) => tool.function.name)

    const withoutMcp = toolsToSend(localFloorplan, new Set(), true)
    expect(names(withoutMcp)).toEqual([
      'toolman_read_design_model',
      'toolman_correct_interpretation',
      LOAD_TOOLS_NAME,
    ])
    expect(withoutMcp.at(-1)!.function.description).toContain('toolman_floorplan_model_pipeline')

    const withMcp = toolsToSend(
      [...localFloorplan, def('mcp__sketchup-mcp-server__execute_project_model')],
      new Set(),
      true,
    )
    expect(names(withMcp)).toEqual([
      'toolman_floorplan_parse_pipeline',
      'toolman_floorplan_model_pipeline',
      'toolman_read_design_model',
      'toolman_correct_interpretation',
      'mcp__sketchup-mcp-server__execute_project_model',
    ])
  })

  it('shows narrow tool families as one category and lists them on request', () => {
    const def = (name: string, description = '') => ({
      type: 'function' as const,
      function: { name, description, parameters: {} },
    })
    const allowed = [
      def('mcp__sketchup-mcp-server__create_wall'),
      def('mcp__sketchup-mcp-server__search_warehouse', '[sketchup] 在 3D Warehouse 搜索模型。返回结果列表'),
      def('mcp__sketchup-mcp-server__download_from_warehouse'),
    ]
    const loader = toolsToSend(allowed, new Set()).at(-1)!.function.description
    expect(loader).toContain('create_wall')
    expect(loader).toContain('在线模型库（2 个）')
    expect(loader).not.toContain('search_warehouse')

    const { loaded, groups } = resolveLoadToolNames(['在线模型库'], allowed)
    expect(loaded).toEqual([])
    expect(groups).toEqual({ 在线模型库: ['search_warehouse：在 3D Warehouse 搜索模型', 'download_from_warehouse'] })
    expect(resolveLoadToolNames(['search_warehouse'], allowed).loaded).toEqual([
      'mcp__sketchup-mcp-server__search_warehouse',
    ])
  })

  it('points fs_read on a drawing to the parse report instead of returning bytes', () => {
    expect(binaryReadNotice('PLY.dwg')).toContain('floorplan_parse_report.md')
    expect(binaryReadNotice('scripts/su_phases/floorplan_wall_overlay.png')).toContain('toolman_view_image')
    expect(binaryReadNotice('.toolman/su/floorplan_parse_report.md')).toBeNull()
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
