import { describe, expect, it, vi, beforeEach } from 'vitest'

vi.mock('../../tool-executor.service', () => ({
  executeToolCall: vi.fn(),
}))

vi.mock('../task-event.service', () => ({
  emitTaskToolStarted: vi.fn(),
  emitTaskToolFinished: vi.fn(),
  emitTaskRetry: vi.fn(),
  emitTaskCheckpoint: vi.fn(),
}))

vi.mock('./checkpoint', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./checkpoint')>()
  return {
    ...actual,
    createTaskToolCheckpoint: vi.fn(actual.createTaskToolCheckpoint),
    rollbackTaskToolCheckpoint: vi.fn(actual.rollbackTaskToolCheckpoint),
    cleanupTaskToolCheckpoint: vi.fn(actual.cleanupTaskToolCheckpoint),
  }
})

import { executeToolCall } from '../../tool-executor.service'
import { readJsonToolFailureMessage, runTaskTool } from './tool-runner'

describe('runTaskTool', () => {
  beforeEach(() => {
    vi.mocked(executeToolCall).mockReset()
  })

  it('returns output on first success', async () => {
    vi.mocked(executeToolCall).mockResolvedValueOnce('ok')

    const result = await runTaskTool('fs_read', '{}', {})
    expect(result.output).toBe('ok')
    expect(result.attempts).toBe(1)
    expect(result.policy.category).toBe('readonly')
  })

  it('uses a stable wall id for retries of the same task step', async () => {
    vi.mocked(executeToolCall).mockResolvedValueOnce('created')

    await runTaskTool(
      'mcp__sketchup-mcp-server__create_wall',
      JSON.stringify({ start_x: 0, start_y: 0, start_z: 0, end_x: 4000, end_y: 0, end_z: 0, height: 2400, thickness: 120 }),
      {},
      { task: { id: 'task-1' } as never, stepId: 'step-1' },
    )

    const [, argsJson] = vi.mocked(executeToolCall).mock.calls[0]!
    expect(JSON.parse(String(argsJson)).wall_id).toBe('agent_task-1_step-1')
  })

  it('retries transient failures for bash', async () => {
    vi.mocked(executeToolCall)
      .mockRejectedValueOnce(new Error('temporary'))
      .mockResolvedValueOnce('done')

    const result = await runTaskTool('bash', '{}', {})
    expect(result.output).toBe('done')
    expect(result.attempts).toBe(2)
    expect(executeToolCall).toHaveBeenCalledTimes(2)
  })

  it('throws when import_floorplan returns Floorplan import failed prose', async () => {
    vi.mocked(executeToolCall).mockResolvedValueOnce(
      'Floorplan import failed: source_path, source_reference, or import_id is required.',
    )
    await expect(
      runTaskTool('mcp__sketchup-mcp-server__import_floorplan_to_model', '{}', {}),
    ).rejects.toThrow(/Floorplan import failed|source_path/)
  })

  it('throws when import_source_pipeline soft-fails missing design_model', async () => {
    vi.mocked(executeToolCall).mockResolvedValueOnce(
      'Import source pipeline failed: File not found: /tmp/su/design_model.json',
    )
    await expect(
      runTaskTool('mcp__sketchup-mcp-server__import_source_pipeline', '{}', {}),
    ).rejects.toThrow(/Import source pipeline failed|design_model/)
  })

  it('throws when execute_project_model soft-fails', async () => {
    vi.mocked(executeToolCall).mockResolvedValueOnce(
      'Project execution failed: File not found: /tmp/su/design_model.json',
    )
    await expect(
      runTaskTool('mcp__sketchup-mcp-server__execute_project_model', '{}', {}),
    ).rejects.toThrow(/Project execution failed|design_model/)
  })

  it('keeps a source-constraint validation failure as a completed result', async () => {
    const output = JSON.stringify({
      status: 'failed',
      checked_count: 63,
      failure_count: 7,
      constraints_path: 'imports/import_009/constraints.json',
    })
    vi.mocked(executeToolCall).mockResolvedValueOnce(output)
    await expect(
      runTaskTool('mcp__sketchup-mcp-server__validate_import_source_constraints', '{}', {}),
    ).resolves.toMatchObject({ output })
  })

  it('treats JSON status=failed as a tool error', async () => {
    vi.mocked(executeToolCall).mockResolvedValueOnce(
      JSON.stringify({ status: 'failed', error: 'Invalid design model: File not found' }),
    )
    await expect(runTaskTool('mcp__sketchup-mcp-server__organize_project_entities', '{}', {})).rejects.toThrow(
      /Invalid design model/,
    )
  })

  it('treats geometry_qa_failed / cleanup_failed as soft tool errors', async () => {
    vi.mocked(executeToolCall).mockResolvedValueOnce(
      JSON.stringify({
        status: 'geometry_qa_failed',
        reason: 'Wall geometry QA failed before bridge execution.',
      }),
    )
    await expect(
      runTaskTool('mcp__sketchup-mcp-server__execute_project_model', '{}', {}),
    ).rejects.toThrow(/geometry_qa_failed|Wall geometry QA failed/)

    vi.mocked(executeToolCall).mockResolvedValueOnce(
      JSON.stringify({ status: 'cleanup_failed', reason: 'Pre-execution cleanup failed' }),
    )
    await expect(
      runTaskTool('mcp__sketchup-mcp-server__execute_project_model', '{}', {}),
    ).rejects.toThrow(/cleanup_failed|Pre-execution cleanup failed/)
  })

  it('does not dump full design_model JSON into soft-failure errors', async () => {
    const huge = {
      status: 'geometry_qa_failed',
      reason: 'Wall geometry QA failed before bridge execution. A_dup=0 B_bad_overlap=2.',
      execution_qa: { A_dup: 0, B_bad_overlap: 2, C_junction: 43 },
      geometry_qa: {
        blockers: [
          {
            relation: 'junction_untrimmed',
            wall_ids: ['import_001_wall_047', 'import_001_wall_050'],
            detail: 'Centerline T_junction still has solid footprint overlap depth=120.0mm',
          },
        ],
      },
      design_model: {
        walls: Object.fromEntries(
          [...Array(80)].map((_, i) => [`w${i}`, { path: [[0, 0, 0], [1, 0, 0]] }]),
        ),
      },
    }
    vi.mocked(executeToolCall).mockResolvedValueOnce(JSON.stringify(huge))
    let message = ''
    try {
      await runTaskTool('mcp__sketchup-mcp-server__execute_project_model', '{}', {})
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    }
    expect(message).toMatch(/geometry_qa_failed/)
    expect(message).toMatch(/B=2/)
    expect(message.length).toBeLessThan(1500)
    expect(message).not.toMatch(/"design_model"/)
  })
})

describe('readJsonToolFailureMessage', () => {
  it('extracts error from failed status JSON', () => {
    expect(
      readJsonToolFailureMessage('{"status":"failed","error":"No entities"}'),
    ).toBe('No entities')
    expect(readJsonToolFailureMessage('{"status":"success"}')).toBeNull()
    expect(
      readJsonToolFailureMessage('{"status":"failed","checked_count":63,"failure_count":7}'),
    ).toBeNull()
  })
})
