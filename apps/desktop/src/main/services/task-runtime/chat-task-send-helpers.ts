import type { ContentBlock } from '@toolman/shared'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { writeBlobFromBuffer } from '../blob.service'
import { resolveTaskDomainAdapter } from './domains/registry'
import { resolveParseJson } from './floorplan-artifacts'
import { getAgentTask } from './store'
import { currentTurnHistory, resolveTurnOutputFileLinks } from './task-output-files'
import { stepsFromTaskHistory } from './task-progress-presenter'
import { resolveTaskToolWorkingDirectory } from './task-workspace.service'

type TaskReflectionMetadata = {
  verdict?: string
  reason?: string
  summary?: string
}

function readLastReflection(task: ReturnType<typeof getAgentTask>): TaskReflectionMetadata | undefined {
  const raw = task?.metadata?.lastReflection
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  return raw as TaskReflectionMetadata
}

export function readTaskFailureReason(task: NonNullable<ReturnType<typeof getAgentTask>>): string | undefined {
  return (
    (typeof task.metadata.orchestratorFailureReason === 'string'
      ? task.metadata.orchestratorFailureReason
      : undefined) ||
    (typeof task.metadata.stageGateFailureReason === 'string'
      ? task.metadata.stageGateFailureReason
      : undefined) ||
    (typeof task.metadata.executorFailureReason === 'string'
      ? task.metadata.executorFailureReason
      : undefined) ||
    readLastReflection(task)?.reason?.trim()
  )
}

function isUnreliableReflectionSummary(summary: string): boolean {
  return /未包含|任务图标|task icon/i.test(summary)
}

/** Local models often emit Latin-only summaries; prefer Chinese digests instead. */
function isMostlyLatinAssistantText(text: string): boolean {
  const compact = text.replace(/\s+/g, '')
  if (!compact) return false
  const latin = (compact.match(/[A-Za-z]/g) || []).length
  const cjk = (compact.match(/[\u4e00-\u9fff]/g) || []).length
  if (cjk >= 8) return false
  return latin / compact.length >= 0.55
}

/** Shorten English validation / MCP dumps for the chat bubble / thinking log. */
export function localizeTaskFailureReason(reason: string): string {
  let text = reason.trim()
  if (!text) return text

  // Child-process errors may include the full injected Bash/Python command.
  // Keep only stderr/stdout after the heredoc terminator for user-facing text.
  if (/^Command failed:/i.test(text)) {
    let output = ''
    for (const delimiter of ['\nPY\n', '\nEOF\n']) {
      const delimiterIndex = text.lastIndexOf(delimiter)
      if (delimiterIndex >= 0) {
        output = text.slice(delimiterIndex + delimiter.length).trim()
        break
      }
    }
    if (!output) return '命令执行失败（未返回可读错误信息）'
    const lines = output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
    const tracebackIndex = output.lastIndexOf('Traceback (most recent call last):')
    const detail = tracebackIndex >= 0 ? lines.slice(-2).join(' ') : lines.slice(-6).join(' ')
    return `命令执行失败：${detail.slice(-600)}`
  }

  // Nested "Error: Error executing…" prefixes from MCP wrappers.
  text = text.replace(/^(?:Error:\s*)+/i, '').trim()

  const placeMissing = /place_component[\s\S]*?component_name[\s\S]*?Field required/i.test(text)
  if (placeMissing) {
    return 'place_component 缺少必填参数 component_name（请指定组件名，或改用移动/旋转/材质等编辑工具）'
  }
  const extractMissing = /extract_floorplan_source[\s\S]*?import_id[\s\S]*?Field required/i.test(text)
  if (extractMissing) {
    return 'extract_floorplan_source 缺少 import_id（请先 register/prepare 导入，或直接用 import_source_pipeline）'
  }

  if (/validation error/i.test(text) && /Field required/i.test(text)) {
    const field =
      text.match(/for\s+(\w+)Arguments\s*\r?\n\s*([A-Za-z0-9_]+)\s*\r?\n\s*Field required/i) ||
      text.match(/(\w+)\s*:\s*1 validation error for \1Arguments\s*\r?\n\s*([A-Za-z0-9_]+)\s*\r?\n\s*Field required/i) ||
      text.match(/executing tool\s+(\w+):[\s\S]*?\r?\n\s*([A-Za-z0-9_]+)\s*\r?\n\s*Field required/i)
    if (field?.[1] && field?.[2]) {
      return `${field[1]} 缺少必填参数 ${field[2]}`
    }
    return '工具参数不完整（缺少必填字段）'
  }
  if (/^Error executing tool\s+(\S+):\s*/i.test(text)) {
    return text.replace(/^Error executing tool\s+(\S+):\s*/i, '工具 $1 执行失败：')
  }
  if (/executing tool\s+(\S+):\s*/i.test(text)) {
    return text.replace(/[\s\S]*?executing tool\s+(\S+):\s*/i, '工具 $1 执行失败：')
  }
  return text
}

export function normalizeTaskAssistantText(text: string, resolvedPaths: string[]): string {
  let result = text
    .replace(/[`'"]/g, '')
    .replace(/\[([^\]]+\.(?:xlsx?|docx?|csv|pdf|txt|md))\]\([^)]*\)/gi, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

  if (resolvedPaths.length > 0) {
    result = result.replace(/(?:保存位置|路径)[：:]\s*\S+/gi, '').trim()
  }

  return result
}

function genericDigest(task: NonNullable<ReturnType<typeof getAgentTask>>): string {
  const lines = stepsFromTaskHistory(task).map((step) => {
    const mark =
      step.status === 'completed'
        ? '✓'
        : step.status === 'failed'
          ? '✗'
          : step.status === 'skipped'
            ? '○'
            : step.status === 'running'
              ? '…'
              : '·'
    return `${mark} ${step.title}`
  })
  if (lines.length === 0) return ''
  return ['## 步骤进度', ...lines].join('\n')
}

function formatStepDigest(task: NonNullable<ReturnType<typeof getAgentTask>>): string {
  const adapter = resolveTaskDomainAdapter(task)
  const outcome = adapter.formatOutcome?.(task)
  if (outcome?.digest) return outcome.digest
  return genericDigest(task)
}

function formatModelingResult(task: NonNullable<ReturnType<typeof getAgentTask>>): string {
  const adapter = resolveTaskDomainAdapter(task)
  return adapter.formatOutcome?.(task)?.body?.trim() || ''
}

export function buildTaskAssistantReply(task: NonNullable<ReturnType<typeof getAgentTask>>): string {
  const reflection = readLastReflection(task)
  const outputPaths = resolveTurnOutputFileLinks(task)
  const modeling = formatModelingResult(task)
  const parseConfirm =
    task.status === 'completed' &&
    (task.metadata?.awaitingFloorplanConfirm === true || /### 图纸识别（请确认）/.test(modeling))
  const digest = parseConfirm ? '' : formatStepDigest(task)

  if (task.status === 'completed') {
    const summary = reflection?.summary?.trim()
    const usableSummary =
      summary &&
      !isUnreliableReflectionSummary(summary) &&
      !isMostlyLatinAssistantText(summary)
        ? summary
        : null
    const narration =
      typeof task.metadata?.agentNarration === 'string' ? task.metadata.agentNarration.trim() : ''
    const override = task.metadata?.finishOverride as { gaps?: unknown; reason?: unknown } | undefined
    const openItems =
      override && typeof override.reason === 'string' && Array.isArray(override.gaps) && override.gaps.length > 0
        ? `未做的项：\n- ${override.gaps.map(String).join('\n- ')}\n原因：${override.reason}`
        : ''
    const fallback =
      outputPaths.length > 0
        ? usableSummary || '任务已完成，生成的文件见下方链接。'
        : usableSummary || task.notes?.trim() || '任务已完成。'
    const body = [narration, openItems, modeling || (narration ? '' : fallback)].filter(Boolean).join('\n\n')
    return [digest, body].filter(Boolean).join('\n\n')
  }

  if (task.status === 'failed') {
    const reasonRaw = readTaskFailureReason(task)
    const reason = reasonRaw ? localizeTaskFailureReason(reasonRaw) : undefined
    const summary = reflection?.summary?.trim()
    const usableSummary =
      summary && !isMostlyLatinAssistantText(summary) ? summary : null
    const narration =
      typeof task.metadata?.agentNarration === 'string' ? task.metadata.agentNarration.trim() : ''
    const body = [
      narration,
      modeling,
      outputPaths.length > 0 && usableSummary
        ? `${usableSummary}${reason ? `\n\n⚠️ 任务状态：失败（${reason}）` : ''}`
        : reason
          ? `任务失败：${reason}`
          : '任务失败。',
    ]
      .filter(Boolean)
      .join('\n\n')
    return [digest, body].filter(Boolean).join('\n\n')
  }

  if (task.status === 'paused') {
    const roundLimitPause =
      typeof task.metadata?.roundLimitPause === 'string' ? task.metadata.roundLimitPause.trim() : ''
    const narration =
      roundLimitPause && typeof task.metadata?.agentNarration === 'string' ? task.metadata.agentNarration.trim() : ''
    return [digest, narration, modeling, roundLimitPause ? `⏸ ${roundLimitPause}。` : '任务已暂停。恢复后可继续执行。']
      .filter(Boolean)
      .join('\n\n')
  }

  if (task.status === 'cancelled') {
    return [digest, '任务已取消。'].filter(Boolean).join('\n\n')
  }

  if (task.status === 'pending' && !modeling) {
    const blocked = task.history.filter(
      (step) => step.kind === 'custom' && step.status === 'pending' && step.input?.plannedKind === 'tool',
    )
    if (blocked.length > 0) {
      const lines = blocked.map((step) => {
        const reason =
          typeof step.input?.blockedReason === 'string' ? step.input.blockedReason : '步骤无法转换为可执行的工具调用'
        return `- ${step.title}：${reason}`
      })
      return [digest, `以下步骤没有执行：\n${lines.join('\n')}`].filter(Boolean).join('\n\n')
    }
  }

  return [digest, modeling || `任务当前状态：${task.status}`].filter(Boolean).join('\n\n')
}

function parseSourceKind(root: string): string {
  const parsePath = join(root, resolveParseJson(root))
  if (!existsSync(parsePath)) return ''
  try {
    const parsed = JSON.parse(readFileSync(parsePath, 'utf8')) as { source_kind?: unknown }
    return typeof parsed.source_kind === 'string' ? parsed.source_kind : ''
  } catch {
    return ''
  }
}

export function buildTaskAssistantContentBlocks(
  task: NonNullable<ReturnType<typeof getAgentTask>>,
  thinkingText?: string,
  thinkingMeta?: { startedAtMs?: number; durationSeconds?: number },
): ContentBlock[] {
  const rawText = buildTaskAssistantReply(task)
  const paths = resolveTurnOutputFileLinks(task)
  const text = normalizeTaskAssistantText(rawText, paths)
  const blocks: ContentBlock[] = []

  // Full tool cards in the bubble (progress checklist lives in TaskStatusMenu).
  // Use raw history — not displayTaskToolSteps dedupe alone — so branch/skipped
  // runs still appear. Prefer chronological order; cap very long outputs only.
  const seenToolIds = new Set<string>()
  for (const full of currentTurnHistory(task)) {
    if (full.kind !== 'tool' || !full.input?.toolName) continue
    if (
      full.status !== 'completed' &&
      full.status !== 'failed' &&
      full.status !== 'running' &&
      full.status !== 'skipped'
    ) {
      continue
    }
    if (seenToolIds.has(full.id)) continue
    seenToolIds.add(full.id)
    blocks.push({
      type: 'tool',
      toolCallId: full.id,
      name: full.input.toolName,
      arguments: typeof full.input.argsJson === 'string' ? full.input.argsJson : undefined,
      result: (() => {
        const raw =
          typeof full.output?.text === 'string'
            ? full.output.text
            : full.error?.trim() ||
              (full.status === 'running' ? '' : full.status === 'skipped' ? '已跳过' : '')
        const localized =
          full.status === 'failed' || /validation error|Field required|Error executing tool/i.test(raw)
            ? localizeTaskFailureReason(raw)
            : raw
        return localized.length > 400 ? `${localized.slice(0, 400)}…` : localized
      })(),
      status:
        full.status === 'failed'
          ? 'failed'
          : full.status === 'running'
            ? 'running'
            : 'done',
    })
  }

  const trimmedThinking = thinkingText?.trim()
  if (trimmedThinking) {
    blocks.push({
      type: 'thinking',
      text: trimmedThinking,
      ...(typeof thinkingMeta?.startedAtMs === 'number'
        ? { startedAtMs: thinkingMeta.startedAtMs }
        : {}),
      ...(typeof thinkingMeta?.durationSeconds === 'number'
        ? { durationSeconds: thinkingMeta.durationSeconds }
        : {}),
    })
  }

  if (text.trim()) {
    blocks.push({ type: 'text', text })
  }

  const turnHistory = currentTurnHistory(task)
  const hasFloorplanParse = turnHistory.some((step) => {
    if (step.kind !== 'tool') return false
    const toolName = String(step.input?.toolName ?? '').split('__').pop() ?? ''
    if (/toolman_floorplan_parse_pipeline/i.test(toolName)) return step.status === 'completed' || step.status === 'failed'
    if (step.status !== 'completed') return false
    if (/toolman_floorplan_vector_parse/i.test(toolName)) return true
    const argsJson = typeof step.input?.argsJson === 'string' ? step.input.argsJson : ''
    return /^bash$/i.test(toolName) && /floorplan_parse|ezdxf|dwg2dxf/i.test(argsJson)
  })
  const importAttempt = turnHistory.some((step) => {
    if (step.kind !== 'tool') return false
    return /import_source_pipeline|import_floorplan_to_model/i.test(
      String(step.input?.toolName ?? ''),
    )
  })
  const hasDesignModelImport = turnHistory.some((step) => {
    if (step.kind !== 'tool' || step.status !== 'completed') return false
    return /import_source_pipeline|import_floorplan_to_model/i.test(
      String(step.input?.toolName ?? ''),
    )
  })
  // A run that reuses an earlier import still builds from design_model, so it shows the same QA preview.
  const builtModel = turnHistory.some((step) => {
    if (step.kind !== 'tool' || step.status !== 'completed') return false
    return /execute_project_model|toolman_floorplan_model_pipeline/i.test(String(step.input?.toolName ?? ''))
  })
  if (hasFloorplanParse || hasDesignModelImport || builtModel) {
    try {
      const root = resolveTaskToolWorkingDirectory(task)
      if (root) {
        const raster = parseSourceKind(root) === 'raster'
        const qaPreview = {
          name: 'design_model_preview.svg',
          mimeType: 'image/svg+xml',
          alt: 'design_model.json 实际落模几何预览（图中 QA 状态对应当前文件）',
        }
        const surfacePreview = {
          name: 'surface_preview.svg',
          mimeType: 'image/svg+xml',
          alt: '地面和吊顶轮廓预览',
        }
        const qaPreviewPath = join(root, 'scripts/su_phases', qaPreview.name)
        const candidates = existsSync(qaPreviewPath)
          ? [qaPreview]
          : hasDesignModelImport || builtModel
            ? existsSync(join(root, 'scripts/su_phases', surfacePreview.name))
              ? [surfacePreview]
              : []
            : importAttempt || raster
              ? existsSync(join(root, 'scripts/su_phases', surfacePreview.name))
                ? [surfacePreview]
                : []
              : [{ name: 'floorplan_wall_overlay.png', mimeType: 'image/png', alt: '墙体识别叠加图（红色为解析出的墙体，底图为原始 CAD）' }]
        const candidate = candidates
          .map((item) => ({ ...item, path: join(root, 'scripts/su_phases', item.name) }))
          .find((item) => existsSync(item.path))
        for (const image of candidate ? [candidate] : []) {
          const imageBytes = readFileSync(image.path)
          if (imageBytes.byteLength > 8 * 1024 * 1024) continue
          const blob = writeBlobFromBuffer(imageBytes, image.mimeType)
          blocks.push({
            type: 'image',
            path: image.path,
            alt: image.alt,
            blobHash: blob.hash,
            mimeType: blob.mimeType,
          })
        }
      }
    } catch {
      // The parse summary remains available even if image staging fails.
    }
  }

  if (paths.length > 0) {
    blocks.push({
      type: 'local_file_links',
      title: '生成的文件',
      paths,
    })
  }

  return blocks
}
