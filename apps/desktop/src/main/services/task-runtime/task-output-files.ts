import type { AgentTask } from '@toolman/shared'

import {
  collectOutputPathsFromTaskProse,
  collectRecentWorkspaceOutputPaths,
  collectTaskArtifactOutputPaths,
  collectTaskOutputPathsFromHistory,
  sortTaskOutputPaths,
} from './task-output-files-collect'

export {
  isTaskOutputWriteTool,
  extractTaskToolOutputPathsFromArgs,
  extractFileCandidatesFromText,
} from './task-output-files-extract'

export { resolveTaskOutputFilePath } from './task-output-files-resolve'

export { collectTaskOutputPathsFromHistory } from './task-output-files-collect'

/** Prefer tool/artifact outputs; avoid mtime/prose false positives when history exists. */
function resolveTaskOutputFileLinks(task: AgentTask): string[] {
  const paths = new Set<string>()

  for (const path of collectTaskOutputPathsFromHistory(task)) {
    paths.add(path)
  }
  for (const path of collectTaskArtifactOutputPaths(task)) {
    paths.add(path)
  }

  if (paths.size === 0) {
    for (const path of collectOutputPathsFromTaskProse(task)) {
      paths.add(path)
    }
    for (const path of collectRecentWorkspaceOutputPaths(task)) {
      paths.add(path)
    }
  }

  return sortTaskOutputPaths(task, [...paths])
}

/** The steps of the user's latest message; earlier turns of the same task were already answered. */
export function currentTurnHistory(task: AgentTask): AgentTask['history'] {
  const turnStart = Number(task.metadata?.turnHistoryStart ?? 0)
  return turnStart > 0 ? task.history.slice(turnStart) : task.history
}

/** Files to show under the reply to the latest message. */
export function resolveTurnOutputFileLinks(task: AgentTask): string[] {
  const turnStart = Number(task.metadata?.turnHistoryStart ?? 0)
  if (turnStart <= 0) return resolveTaskOutputFileLinks(task)
  const turnStartedAt = Number(task.metadata?.turnStartedAt ?? 0)
  const paths = new Set(collectTaskOutputPathsFromHistory({ ...task, history: currentTurnHistory(task) }))
  if (turnStartedAt > 0) {
    for (const path of collectTaskArtifactOutputPaths(task, turnStartedAt)) paths.add(path)
  }
  return sortTaskOutputPaths(task, [...paths])
}

export function discoverTaskOutputFilePaths(task: AgentTask): string[] {
  return resolveTaskOutputFileLinks(task)
}
