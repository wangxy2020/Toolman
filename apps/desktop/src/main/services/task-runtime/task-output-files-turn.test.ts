import { describe, expect, it, vi } from 'vitest'

import type { AgentTask } from '@toolman/shared'

vi.mock('./artifact.service', () => ({
  listTaskArtifacts: () => ({
    items: [
      { absolutePath: '/tmp/turn-test-old.png', createdAt: 1_000 },
      { absolutePath: '/tmp/turn-test-new.svg', createdAt: 5_000 },
    ],
  }),
}))

vi.mock('node:fs', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs')
  return { ...actual, existsSync: (path: string) => path.startsWith('/tmp/turn-test-') || actual.existsSync(path) }
})

vi.mock('./task-workspace.service', () => ({
  resolveTaskToolWorkingDirectory: () => '/tmp/ws',
  getTaskWorkspacePaths: () => ({ filesDir: '/tmp/ws', subdirs: { files: '/tmp/ws', artifacts: '/tmp/ws' } }),
}))

import { currentTurnHistory, resolveTurnOutputFileLinks } from './task-output-files'

function task(metadata: Record<string, unknown>): AgentTask {
  return {
    id: 't',
    history: [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
    metadata,
    createdAt: 0,
    updatedAt: 0,
  } as unknown as AgentTask
}

describe('turn-scoped reply outputs', () => {
  it('shows only the steps of the latest message', () => {
    expect(currentTurnHistory(task({ turnHistoryStart: 2 })).map((step) => step.id)).toEqual(['c'])
    expect(currentTurnHistory(task({})).map((step) => step.id)).toEqual(['a', 'b', 'c'])
  })

  it('drops files registered by an earlier message of the same task', () => {
    expect(resolveTurnOutputFileLinks(task({ turnHistoryStart: 2, turnStartedAt: 3_000 }))).toEqual(['/tmp/turn-test-new.svg'])
  })
})
