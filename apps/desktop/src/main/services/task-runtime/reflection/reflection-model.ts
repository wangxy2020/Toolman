import { readFileSync, existsSync, statSync } from 'node:fs'
import { join } from 'node:path'

import {
  createModelGateway,
  ProviderError,
  type ChatContentPart,
  type ChatParams,
  type ProviderConfig,
} from '@toolman/model-gateway'

import {
  isTaskBudgetExhausted,
  looksLikeSketchUpOrganizeOnly,
  parseTaskReflectionFromText,
  type AgentTask,
  type TaskReflectionResult,
} from '@toolman/shared'

import { getProviderConfig, parseModelId } from '../../provider.service'
import { listTaskArtifacts } from '../artifact.service'
import { resolveTaskPlannerModelCandidates } from '../resolve-models'
import { updateAgentTaskRecord } from '../store'
import { looksLikeSketchUpFloorplanParseOnlyGoal, looksLikeSketchUpGoal } from '../planner/plan-repair-goals'
import { buildFloorplanParseRepairSteps } from '../planner/plan-repair-sketchup'
import { resolveTaskToolWorkingDirectory } from '../task-workspace.service'
import { buildPlannerAvailableToolsHint } from '../planner/planner-tool-utils'
import { findFloorplanRelativePathForTask } from '../planner/plan-repair-sketchup-floorplan-paths'
import { getSkillContent } from '../../skill.service'
import { buildReflectionSystemPrompt, buildReflectionUserPrompt } from './reflection-prompt'
import {
  floorplanParseReviewNotes,
  rejectReflectionPassWithoutEvidence,
  validateTaskPassEvidence,
} from './reflection-evidence'
import { hasGeomPassEvidence } from './reflection-geom-evidence'
import {
  applyReflectionTokenUsage,
  buildReflectionParseFallback,
} from './reflection-verdict'
import { ReflectionError, type TaskReflectionOptions } from './reflection-types'

const gateway = createModelGateway()

async function callReflectionModelWithId(
  task: AgentTask,
  modelId: string,
  options: TaskReflectionOptions,
): Promise<{ reflection: TaskReflectionResult; task: AgentTask }> {
  if (isTaskBudgetExhausted(task.budget)) {
    throw new ReflectionError('Token 预算已耗尽，无法继续反思', 'INVALID_STATE')
  }

  // SketchUp trunk / organize with verifiable evidence: skip a full reflection LLM call
  // (local models otherwise invent fake “专业分类清单”).
  const goal = task.goal?.trim() || task.title
  const pendingTools = task.history.some((step) => step.status === 'pending' && step.kind === 'tool')
  const parseOnly = looksLikeSketchUpFloorplanParseOnlyGoal(goal)
  const modelReviewGoal =
    /落模|execute_project_model|继续落模|确认.*落模|按图建模|在SU中建模/i.test(goal)
  if (
    !pendingTools &&
    !parseOnly &&
    !modelReviewGoal &&
    (looksLikeSketchUpGoal(goal) || looksLikeSketchUpOrganizeOnly(goal))
  ) {
    const evidence = validateTaskPassEvidence(task)
    if (evidence.ok) {
      const organizeOnly = looksLikeSketchUpOrganizeOnly(goal)
      const geomOk = hasGeomPassEvidence(task)
      return {
        reflection: {
          verdict: 'pass',
          reason: organizeOnly
            ? '分组工具已有可验证 Outliner 产出，跳过反思模型。'
            : geomOk
              ? 'SketchUp 几何回执已通过公差校验，跳过反思模型。'
              : 'SketchUp 步骤已有可验证产出，跳过反思模型。',
          summary: organizeOnly
            ? 'Outliner 分组证据通过（以工具 JSON 的 tree 为准；不改叶子原名）。'
            : geomOk
              ? '几何公差验收通过。'
              : '建模阶段证据通过。',
        },
        task,
      }
    }
  }

  const { providerId, model } = parseModelId(modelId)
  const providerConfig = getProviderConfig(providerId)
  if (!providerConfig) {
    throw new ReflectionError('反思模型 Provider 不可用', 'MODEL_UNAVAILABLE')
  }

  const artifacts = listTaskArtifacts({ taskId: task.id }).items
  let toolsHint = ''
  try {
    toolsHint = buildPlannerAvailableToolsHint(task).slice(0, parseOnly || modelReviewGoal ? 20000 : 3500)
  } catch {
    // Assistant/DB unavailable in unit tests — reflection still runs without the list.
  }
  const imageParts = parseOnly || modelReviewGoal ? floorplanReviewImageParts(task) : []
  const reviewTask = parseOnly || modelReviewGoal
    ? {
        ...task,
        metadata: {
          ...task.metadata,
          floorplanLongTask: true,
          floorplanParseReview: parseOnly ? floorplanParseReviewNotes(task) : task.metadata?.floorplanParseReview,
          floorplanSkillChecklist: sketchUpSkillChecklist(),
          floorplanVisionAttached: imageParts.length > 0,
        },
      }
    : task
  const userText = buildReflectionUserPrompt(reviewTask, artifacts)
  const userContent: string | ChatContentPart[] = imageParts.length > 0
    ? [{ type: 'text', text: userText }, ...imageParts]
    : userText
  const completion = await chatCompleteReflection(providerConfig, {
    model,
    messages: [
      { role: 'system', content: buildReflectionSystemPrompt(toolsHint) },
      { role: 'user', content: userContent },
    ],
    temperature: 0.1,
    maxTokens: parseOnly || modelReviewGoal
      ? Math.max(task.budget.maxReflectionTokens, 2048)
      : Math.min(task.budget.maxReflectionTokens, 768),
    signal: options.signal,
    ...(providerConfig.type === 'ollama' ? { extraBody: { think: false } } : {}),
  })

  let reflection: TaskReflectionResult
  try {
    reflection = parseTaskReflectionFromText(completion.content)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    reflection = buildReflectionParseFallback(task, `反思 JSON 解析失败：${message}`)
  }

  if (reflection.verdict === 'replan' && (!reflection.nextSteps || reflection.nextSteps.length === 0)) {
    reflection = buildReflectionParseFallback(task, 'replan 结果缺少 nextSteps，继续执行剩余步骤。')
  }

  reflection = rejectReflectionPassWithoutEvidence(reviewTask, reflection)
  let working = reviewTask
  if (parseOnly) {
    const continued = continueFloorplanParseUntilConfirmable(reviewTask, reflection)
    reflection = continued.reflection
    working = continued.task
  } else if (modelReviewGoal) {
    const continued = continueModelUntilReviewed(reviewTask, reflection)
    reflection = continued.reflection
    working = continued.task
  }

  const withUsage = applyReflectionTokenUsage(working, completion.usage)
  return { reflection, task: withUsage }
}

function sketchUpSkillChecklist(): string {
  try {
    const content = getSkillContent('sketchup')
    if (content?.trim()) return content.trim().slice(0, 12000)
  } catch {
    // Skill store unavailable in unit tests.
  }
  return ''
}

function imagePart(path: string): ChatContentPart | null {
  if (!existsSync(path)) return null
  try {
    if (statSync(path).size > 4_000_000) return null
    const ext = path.toLowerCase()
    const mime = ext.endsWith('.jpg') || ext.endsWith('.jpeg') ? 'image/jpeg' : 'image/png'
    if (!/\.(png|jpe?g|webp)$/i.test(path)) return null
    const data = readFileSync(path).toString('base64')
    return { type: 'image_url', image_url: { url: `data:${mime};base64,${data}` } }
  } catch {
    return null
  }
}

function floorplanReviewImageParts(task: AgentTask): ChatContentPart[] {
  const roots = new Set<string>()
  try {
    const resolved = resolveTaskToolWorkingDirectory(task)
    if (resolved?.trim()) roots.add(resolved.trim())
  } catch {
    // ignore
  }
  if (task.workspaceRoot?.trim()) roots.add(task.workspaceRoot.trim())
  const parts: ChatContentPart[] = []
  const relative = findFloorplanRelativePathForTask(task)
  for (const root of roots) {
    const candidates = [
      join(root, 'scripts/su_phases/floorplan_wall_overlay.png'),
      join(root, 'scripts/su_phases/model_capture.png'),
      relative ? join(root, relative) : '',
    ]
    for (const path of candidates) {
      if (!path || parts.length >= 3) continue
      const part = imagePart(path)
      if (part) parts.push(part)
    }
    if (parts.length > 0) break
  }
  return parts
}

async function chatCompleteReflection(providerConfig: ProviderConfig, params: ChatParams) {
  try {
    return await gateway.chatComplete(providerConfig, params)
  } catch (error) {
    const user = params.messages.find((message) => message.role === 'user')
    if (!user || typeof user.content === 'string') throw error
    const text = user.content.find((part) => part.type === 'text')?.text ?? ''
    return gateway.chatComplete(providerConfig, {
      ...params,
      messages: params.messages.map((message) =>
        message.role === 'user' ? { ...message, content: text } : message,
      ),
    })
  }
}

function continueFloorplanParseUntilConfirmable(
  task: AgentTask,
  reflection: TaskReflectionResult,
): { reflection: TaskReflectionResult; task: AgentTask } {
  const evidence = validateTaskPassEvidence(task)
  if (evidence.ok) {
    if (reflection.verdict === 'replan' && reflection.nextSteps && reflection.nextSteps.length > 0) {
      return { reflection, task }
    }
    if (reflection.verdict === 'continue') {
      return {
        reflection: {
          ...reflection,
          verdict: 'pass',
          reason: reflection.reason || '解析复核已通过，等待用户确认。',
        },
        task,
      }
    }
    return { reflection, task }
  }
  const rounds = Number(task.metadata?.floorplanParseRepairRounds ?? 0)
  if (rounds >= 8) {
    return {
      reflection: {
        ...reflection,
        verdict: 'fail',
        reason: evidence.reason,
        summary: reflection.summary
          ? `${reflection.summary}（${evidence.reason}）`
          : evidence.reason,
      },
      task,
    }
  }
  const modelSteps = (reflection.nextSteps ?? []).filter((step) => {
    const name = step.tool?.toolName ?? ''
    return name && !/execute_project_model|build_and_execute_rectangular_space|create_rectangular_room/i.test(name)
  })
  const repairSteps = buildFloorplanParseRepairSteps(task).map((step) => ({
    kind: step.kind,
    title: step.title,
    description: step.description,
    tool: step.tool,
  }))
  const nextSteps = modelSteps.length > 0 ? [...repairSteps, ...modelSteps] : repairSteps
  return {
    reflection: {
      verdict: 'replan',
      reason: evidence.reason,
      summary: reflection.summary || '解析结果还不能确认，继续复核并修正识别。',
      nextSteps,
    },
    task: {
      ...task,
      metadata: {
        ...task.metadata,
        floorplanParseRepairRounds: rounds + 1,
      },
    },
  }
}

function continueModelUntilReviewed(
  task: AgentTask,
  reflection: TaskReflectionResult,
): { reflection: TaskReflectionResult; task: AgentTask } {
  const evidence = validateTaskPassEvidence(task)
  if (evidence.ok) {
    if (reflection.verdict === 'continue') {
      return {
        reflection: {
          ...reflection,
          verdict: 'pass',
          reason: reflection.reason || '落模复核已通过。',
        },
        task,
      }
    }
    return { reflection, task }
  }
  const rounds = Number(task.metadata?.floorplanModelReviewRounds ?? 0)
  if (rounds >= 4) {
    return {
      reflection: {
        ...reflection,
        verdict: 'fail',
        reason: evidence.reason,
        summary: reflection.summary
          ? `${reflection.summary}（${evidence.reason}）`
          : evidence.reason,
      },
      task,
    }
  }
  const nextSteps = (reflection.nextSteps ?? []).filter((step) => Boolean(step.tool?.toolName))
  return {
    reflection: {
      verdict: 'replan',
      reason: evidence.reason,
      summary: reflection.summary || '落模结果还需要对照图纸复核。',
      nextSteps:
        nextSteps.length > 0
          ? nextSteps
          : [
              {
                kind: 'tool',
                title: '对照导入源复核模型',
                tool: {
                  toolName: 'mcp__sketchup-mcp-server__review_model_against_import_source',
                  argsJson: JSON.stringify({ project_path: '.' }),
                },
              },
              {
                kind: 'tool',
                title: '场景验收',
                tool: {
                  toolName: 'mcp__sketchup-mcp-server__get_scene_info',
                  argsJson: '{}',
                },
              },
            ],
    },
    task: {
      ...task,
      metadata: {
        ...task.metadata,
        floorplanModelReviewRounds: rounds + 1,
      },
    },
  }
}

export async function callReflectionModel(
  task: AgentTask,
  options: TaskReflectionOptions,
): Promise<{ reflection: TaskReflectionResult; task: AgentTask }> {
  const candidates = resolveTaskPlannerModelCandidates({
    assistantId: task.assistantId,
    explicitPlannerModelId: task.plannerModelId,
  })
  if (candidates.length === 0) {
    throw new ReflectionError('未配置反思模型', 'MODEL_UNAVAILABLE')
  }

  let lastError: unknown
  for (let index = 0; index < candidates.length; index++) {
    const modelId = candidates[index]!
    try {
      const reflected = await callReflectionModelWithId(task, modelId, options)
      if (index > 0) {
        reflected.task = updateAgentTaskRecord(reflected.task.id, { plannerModelId: modelId })
      }
      return reflected
    } catch (error) {
      lastError = error
      const hasFallback = index < candidates.length - 1
      if (error instanceof ReflectionError) {
        if (hasFallback && (error.code === 'REFLECTION_PARSE_FAILED' || error.code === 'MODEL_UNAVAILABLE')) {
          continue
        }
        throw error
      }
      if (error instanceof ProviderError && hasFallback) {
        continue
      }
      if (error instanceof ProviderError) {
        throw new ReflectionError(error.message, 'MODEL_UNAVAILABLE')
      }
      throw error
    }
  }

  if (lastError instanceof ReflectionError) {
    throw lastError
  }
  if (lastError instanceof ProviderError) {
    throw new ReflectionError(lastError.message, 'MODEL_UNAVAILABLE')
  }
  const message = lastError instanceof Error ? lastError.message : String(lastError)
  throw new ReflectionError(message, 'REFLECTION_PARSE_FAILED')
}
