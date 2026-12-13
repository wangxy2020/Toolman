import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

import {
  isBranchOnlyEditMetadata,
  looksLikeSketchUpOrganizeOnly,
  parseToolArgsJsonLenient,
  repairToolArgsJson,
  type TaskPlan,
  type TaskPlanStep,
} from '@toolman/shared'

import { encodeMcpToolName } from '../../mcp-tool-utils'
import { tryMatchSketchUpBranchEditMacro } from '../branch-edit-macros.js'
import { readComposedDesignModel } from '../design-model-files.js'
import {
  looksLikeExplicitModelConfirm,
  looksLikeSketchUpCadGoal,
  looksLikeSketchUpContinueExecuteGoal,
  looksLikeSketchUpFloorplanParseGoal,
  looksLikeParsedFurniturePlacementGoal,
  looksLikeWallContourFloorGoal,
  wallContourFloorThicknessMm,
  looksLikeSketchUpFloorplanParseOnlyGoal,
  looksLikeSketchUpGoal,
  looksLikeSketchUpInteriorFitOutGoal,
} from './plan-repair-goals.js'
import {
  findFirstFloorplanRelativePath,
  findFloorplanRelativePathForTask,
} from './plan-repair-sketchup-floorplan-paths.js'
import { stripInventedOpeningsOnCadExecute } from './plan-repair-sketchup-openings.js'
import {
  listPlannerToolNamesForTask,
  SKETCHUP_BRANCH_FORBIDDEN_TOOLS,
} from './planner-tool-utils.js'
import { resolveTaskToolWorkingDirectory } from '../task-workspace.service'
import { stringifyToolArgs } from './plan-repair-tools-builders.js'

export { stripInventedOpeningsOnCadExecute } from './plan-repair-sketchup-openings.js'
export {
  findFirstFloorplanRelativePath,
  findFloorplanRelativePathForTask,
} from './plan-repair-sketchup-floorplan-paths.js'

const CREATE_MACRO_INTENTS = new Set([
  'create_box',
  'create_wall',
  'create_opening',
  'create_stairs',
  'place_furniture',
  'place_lighting',
  'room_shell',
])

const ROOM_SHELL_TOOL_RE =
  /build_and_execute_rectangular_space|create_rectangular_space|create_rectangular_room|set_project_space|execute_project_model|import_source_pipeline/i

type TaskPlanContext = Pick<
  import('@toolman/shared').AgentTask,
  'id' | 'assistantId' | 'workspaceId' | 'workspaceRoot' | 'metadata'
> & {
  goal?: string
  title?: string
}

/**
 * If the goal clearly matches a create/place macro but the LLM plan used room/import
 * (or omitted the right primitive), replace the plan with the macro steps.
 * Not used by `repairSketchUpCadPlan` — live repair only adjusts args and order.
 */
export function coerceSketchUpMisroutedPlan(plan: TaskPlan, goalText?: string): TaskPlan {
  const goal = (goalText ?? plan.goal ?? '').trim()
  if (!goal) return plan
  // Never rewrite CAD import / floorplan trunk plans into a single primitive macro.
  if (/平面图|户型|导入|dwg|dxf|\.pdf|图纸/i.test(goal)) return plan
  if (looksLikeSketchUpContinueExecuteGoal(goal)) return plan

  const macro = tryMatchSketchUpBranchEditMacro(goal)
  if (!macro || !CREATE_MACRO_INTENTS.has(macro.intent)) return plan

  const toolNames = plan.steps
    .map((step) => step.tool?.toolName ?? '')
    .filter(Boolean)
  const usedRoomOrImport = toolNames.some((name) => ROOM_SHELL_TOOL_RE.test(name))
  const expectedNeedle =
    macro.intent === 'create_opening'
      ? /create_door|create_window/
      : macro.intent === 'place_furniture'
        ? /place_component|search_components/
        : macro.intent === 'room_shell'
          ? /build_and_execute_rectangular_space|create_rectangular_room/
          : new RegExp(macro.intent)
  const hasExpected = toolNames.some((name) => expectedNeedle.test(name))

  if (macro.intent === 'room_shell') {
    // Never keep execute_project_model / import on a plain room goal — that
    // replays leftover CAD walls from a prior floorplan parse.
    const hasFloorplanExecute = toolNames.some((name) =>
      /execute_project_model|import_source_pipeline|import_floorplan_to_model/i.test(name),
    )
    if (hasExpected && !hasFloorplanExecute) return plan
    return { ...plan, summary: macro.summary, steps: macro.steps }
  }

  // Only coerce when the plan clearly used the wrong family (room/import)
  // or omitted the expected primitive entirely.
  if (usedRoomOrImport || !hasExpected) {
    return {
      ...plan,
      summary: macro.summary,
      steps: macro.steps,
    }
  }
  return plan
}

function designModelPathForTask(task?: TaskPlanContext): string | null {
  if (!task) return null
  const roots = new Set<string>()
  try {
    const wd = resolveTaskToolWorkingDirectory(task)
    if (wd?.trim()) roots.add(wd.trim())
  } catch {
    // ignore
  }
  const resolved =
    typeof task.metadata?.resolvedWorkingDirectory === 'string'
      ? task.metadata.resolvedWorkingDirectory.trim()
      : ''
  if (resolved) roots.add(resolved)
  if (task.workspaceRoot?.trim()) roots.add(task.workspaceRoot.trim())
  for (const root of roots) {
    if (!root) continue
    const path = join(root, 'design_model.json')
    if (existsSync(path)) return path
  }
  return null
}

function designModelMissing(task?: TaskPlanContext): boolean {
  if (!task) return false
  return designModelPathForTask(task) == null
}

function designModelNeedsExecute(task?: TaskPlanContext): boolean {
  if (!task) return false
  const path = designModelPathForTask(task)
  if (!path) return false
  try {
    const dm = JSON.parse(readFileSync(path, 'utf8')) as {
      metadata?: { execution_sync?: { status?: string; reason?: string } }
    }
    const sync = dm.metadata?.execution_sync
    if (!sync) return false
    return (
      sync.status === 'dirty' ||
      sync.reason === 'floorplan_imported' ||
      /import/i.test(String(sync.reason ?? ''))
    )
  } catch {
    return false
  }
}

type VectorInterpretationInfo = {
  relativePath: string
  absolutePath: string
  wallCount: number
  widthMm: number
  depthMm: number
  wallHeightMm: number
}

/** True when design_model is the MCP coarse 6×4 shell (or far fewer walls than vector parse). */
function designModelIsCoarseOrStale(
  task?: TaskPlanContext,
  interpretation?: VectorInterpretationInfo | null,
): boolean {
  const path = designModelPathForTask(task)
  if (!path) return false
  try {
    const dm = (readComposedDesignModel(path) ?? {}) as {
      walls?: Record<string, unknown> | unknown[]
      spaces?: Record<string, { source?: { assumptions?: unknown[] } }>
      import_sessions?: Record<string, { scale?: { width?: unknown; depth?: unknown } }>
    }
    const walls = dm.walls
    const wallCount = Array.isArray(walls)
      ? walls.length
      : walls && typeof walls === 'object'
        ? Object.keys(walls).length
        : 0
    const session = Object.values(dm.import_sessions ?? {})[0]
    const width = Number(session?.scale?.width)
    const depth = Number(session?.scale?.depth)
    const assumptions = Object.values(dm.spaces ?? {})
      .flatMap((space) => space.source?.assumptions ?? [])
      .map(String)
      .join('\n')
    const coarseAssumptions =
      /coarse|6000 mm by 4000|No source-verified wall/i.test(assumptions)
    const defaultShell =
      wallCount > 0 &&
      wallCount <= 4 &&
      (coarseAssumptions ||
        (width === 6000 && depth === 4000) ||
        (Number.isFinite(width) &&
          Number.isFinite(depth) &&
          width <= 6000 &&
          depth <= 4000 &&
          wallCount <= 4))
    if (defaultShell) return true
    if (interpretation && interpretation.wallCount >= 8 && wallCount < Math.max(4, Math.floor(interpretation.wallCount * 0.25))) {
      return true
    }
    return false
  } catch {
    return false
  }
}

/** Always put execute_project_model before organize_project_entities when both exist. */
export function ensureExecuteBeforeOrganize(plan: TaskPlan): TaskPlan {
  const executeIdx = plan.steps.findIndex((s) =>
    /execute_project_model/i.test(s.tool?.toolName ?? ''),
  )
  const organizeIdx = plan.steps.findIndex((s) =>
    /organize_project_entities/i.test(s.tool?.toolName ?? ''),
  )
  if (executeIdx < 0 || organizeIdx < 0 || organizeIdx > executeIdx) return plan
  const steps = [...plan.steps]
  const [org] = steps.splice(organizeIdx, 1)
  const insertAt = steps.findIndex((s) => /execute_project_model/i.test(s.tool?.toolName ?? ''))
  if (insertAt < 0) return plan
  steps.splice(insertAt + 1, 0, org!)
  return { ...plan, steps }
}

/**
 * After CAD import, "下一阶段 / 落模 / 结构化建模" must call execute_project_model
 * before organize. Organize-without-entities is the common failure mode.
 */
export function coerceSketchUpContinueExecutePlan(
  plan: TaskPlan,
  goalText?: string,
  task?: TaskPlanContext,
): TaskPlan {
  const goal = (goalText ?? plan.goal ?? '').trim()
  if (!goal) return plan
  if (looksLikeSketchUpOrganizeOnly(goal)) return plan

  const continueGoal = looksLikeSketchUpContinueExecuteGoal(goal)
  const dirty = designModelNeedsExecute(task)
  const missingModel = designModelMissing(task)
  const hasImport = plan.steps.some((s) => /import_source_pipeline/i.test(s.tool?.toolName ?? ''))
  const hasExecute = plan.steps.some((s) => /execute_project_model/i.test(s.tool?.toolName ?? ''))
  const hasOrganize = plan.steps.some((s) =>
    /organize_project_entities/i.test(s.tool?.toolName ?? ''),
  )
  // Import→organize→execute is a class failure even when design_model is not dirty yet
  // (truth file is created during import). Always reorder when both tools are planned.
  if (hasExecute && hasOrganize) {
    plan = ensureExecuteBeforeOrganize(plan)
  }
  if (!continueGoal && !dirty && !(hasImport && hasOrganize)) {
    return hasExecute && hasOrganize ? ensureExecuteBeforeOrganize(plan) : plan
  }

  // Only rewrite when continue/dirty language applies; dirty alone only fixes
  // organize-before-execute mistakes (not unrelated short plans).
  const withoutParseBash = continueGoal
    ? {
        ...plan,
        steps: plan.steps.filter((step) => {
          if (step.tool?.toolName !== 'bash') return true
          const args = parseToolArgsJsonLenient(step.tool.argsJson || '{}')
          const command = typeof args.command === 'string' ? args.command : ''
          return !/floorplan_parse_report|floorplan_parse\.json|ezdxf\.readfile|dwg2dxf|source_kind|tesseract/i.test(
            command,
          )
        }),
      }
    : plan
  const toolNames = withoutParseBash.steps
    .map((step) => step.tool?.toolName ?? '')
    .filter(Boolean)
  const workingExecute = toolNames.some((name) => /execute_project_model/i.test(name))
  const workingOrganize = toolNames.some((name) => /organize_project_entities/i.test(name))
  const workingImport = toolNames.some((name) =>
    /import_source_pipeline|import_floorplan_to_model/i.test(name),
  )
  const workingCoarsePipeline = toolNames.some((name) =>
    /import_source_pipeline/i.test(name),
  )
  const working = ensureExecuteBeforeOrganize(withoutParseBash)
  const interpretationEarly = readVectorInterpretationInfo(task)
  const coarseOrStaleModel = designModelIsCoarseOrStale(task, interpretationEarly)
  // Continue + missing/stale design_model, or vector walls available while plan still
  // uses coarse import_source_pipeline: do not trust the import+execute skeleton.
  const forceRebuild =
    continueGoal &&
    (missingModel ||
      coarseOrStaleModel ||
      Boolean(interpretationEarly && interpretationEarly.wallCount >= 4 && workingCoarsePipeline))

  if (workingImport && workingExecute && !forceRebuild) {
    return workingOrganize ? ensureExecuteBeforeOrganize(working) : working
  }

  if (workingExecute && !forceRebuild) {
    return workingOrganize ? ensureExecuteBeforeOrganize(working) : working
  }

  // Missing execute (or continue with no design_model): rebuild import→execute.
  // import+organize without execute also rebuilds so落模 is not skipped.
  if (!continueGoal && !(dirty && workingOrganize) && !(workingImport && workingOrganize)) {
    return working
  }
  // Continue-after-confirm must rewrite even if the tool catalog is still empty
  // (otherwise a parse-only bash plan is left intact and re-asks for confirmation).
  if (
    !continueGoal &&
    !(workingImport && workingOrganize) &&
    !allowedHas(task, 'execute_project_model')
  ) {
    return working
  }

  const projectPath = projectPathForPatch(plan)
  const floorplan = findFloorplanRelativePathForTask(task)
  const steps: TaskPlanStep[] = []
  const canImport =
    !task ||
    allowedHas(task, 'import_source_pipeline') ||
    allowedHas(task, 'import_floorplan_to_model') ||
    continueGoal
  let interpretation = interpretationEarly
  // Old parse reports without wall segments must be upgraded before落模.
  if (continueGoal && !interpretation && floorplan && canImport) {
    steps.push(floorplanParseStep(task))
  } else if (continueGoal && interpretation && interpretation.wallCount < 4 && floorplan) {
    steps.push(floorplanParseStep(task))
    interpretation = null
  }

  // After parse-only / missing truth, design_model may not exist — import before execute.
  const needsImportGate =
    workingImport ||
    (continueGoal && missingModel) ||
    Boolean(interpretation) ||
    (!dirty && Boolean(floorplan) && canImport) ||
    (continueGoal && Boolean(floorplan))
  if (needsImportGate && canImport) {
    const priorImport = working.steps.find((s) =>
      /import_source_pipeline|import_floorplan_to_model/i.test(s.tool?.toolName ?? ''),
    )
    const importArgs = parseToolArgsJsonLenient(priorImport?.tool?.argsJson || '{}')
    const sourcePath =
      (typeof importArgs.source_path === 'string' && importArgs.source_path.trim()
        ? importArgs.source_path.trim()
        : null) ||
      (typeof importArgs.source_file === 'string' && importArgs.source_file.trim()
        ? importArgs.source_file.trim()
        : null) ||
      floorplan
    const importId =
      typeof importArgs.import_id === 'string' && importArgs.import_id.trim()
        ? importArgs.import_id.trim()
        : 'import_001'
    if (interpretation || steps.some((s) => s.tool?.toolName === 'bash')) {
      // Prefer vector walls → design_model; never fall back to coarse 6×4 pipeline here.
      steps.push({
        kind: 'tool',
        title: '按矢量墙段写入 design_model',
        description:
          'import_floorplan_to_model + source_interpretation.json（CAD 墙段，非 coarse 壳）。',
        tool: {
          toolName: mcp('import_floorplan_to_model'),
          argsJson: stringifyToolArgs({
            project_path: projectPath,
            ...(sourcePath ? { source_path: sourcePath } : { import_id: importId }),
            import_id: importId,
            source_interpretation_path:
              interpretation?.relativePath || SOURCE_INTERPRETATION_JSON,
            wall_height: interpretation?.wallHeightMm ?? 2500,
            wall_thickness: 120,
            width: interpretation?.widthMm,
            depth: interpretation?.depthMm,
            overwrite: true,
          }),
        },
      })
    } else if (sourcePath) {
      steps.push({
        kind: 'tool',
        title: priorImport?.title || '导入 design_model',
        description: '识别确认后登记/更新 design_model（须带 source_path）。',
        tool: {
          toolName: mcp('import_source_pipeline'),
          argsJson: stringifyToolArgs({
            ...importArgs,
            project_path:
              typeof importArgs.project_path === 'string' && importArgs.project_path.trim()
                ? importArgs.project_path
                : projectPath,
            source_path: sourcePath,
            import_id: importId,
            mode:
              typeof importArgs.mode === 'string' && importArgs.mode.trim()
                ? importArgs.mode
                : 'standard',
            overwrite: importArgs.overwrite !== false,
          }),
        },
      })
    }
  }

  steps.push({
    kind: 'tool',
    title: '围护落模到 SketchUp',
    description: 'execute_project_model（clean_before_execute）。',
    tool: {
      toolName: mcp('execute_project_model'),
      argsJson: stringifyToolArgs({
        project_path: projectPath,
        clean_before_execute: true,
      }),
    },
  })

  if (
    workingOrganize &&
    (continueGoal || workingImport || allowedHas(task, 'organize_project_entities'))
  ) {
    const priorOrg = working.steps.find((s) =>
      /organize_project_entities/i.test(s.tool?.toolName ?? ''),
    )
    const orgArgs = parseToolArgsJsonLenient(priorOrg?.tool?.argsJson || '{}')
    steps.push({
      kind: 'tool',
      title: priorOrg?.title || '三级分组',
      description: '落模后再整理 Outliner。',
      tool: {
        toolName: mcp('organize_project_entities'),
        argsJson: stringifyToolArgs({
          ...orgArgs,
          project_path:
            typeof orgArgs.project_path === 'string' && orgArgs.project_path.trim()
              ? orgArgs.project_path
              : projectPath,
          scheme: typeof orgArgs.scheme === 'string' ? orgArgs.scheme : 'by_category',
          max_depth: typeof orgArgs.max_depth === 'number' ? orgArgs.max_depth : 3,
          include_structure: orgArgs.include_structure !== false,
          force: true,
          dry_run: false,
          use_scene_fallback: orgArgs.use_scene_fallback !== false,
        }),
      },
    })
  }

  if (
    continueGoal ||
    allowedHas(task, 'get_scene_info') ||
    toolNames.some((n) => /get_scene_info/i.test(n))
  ) {
    steps.push({
      kind: 'tool',
      title: '场景验收',
      description: '读取落模后的场景摘要。',
      tool: {
        toolName: mcp('get_scene_info'),
        argsJson: stringifyToolArgs({}),
      },
    })
  }

  return {
    ...working,
    summary: '确认后落模：导入(如需) → execute_project_model → 分组/验收',
    steps,
  }
}

const PHASE_DIR = 'scripts/su_phases'
const PARSE_REPORT_MD = `${PHASE_DIR}/floorplan_parse_report.md`
const PARSE_REPORT_JSON = `${PHASE_DIR}/floorplan_parse.json`
const SOURCE_INTERPRETATION_JSON = `${PHASE_DIR}/source_interpretation.json`

/**
 * Floorplan recognition → confirmable report.
 * Prefers DWG/DXF vector parse; falls back to image/hand-drawn inventory + OCR.
 * Never treats coarse import_source_pipeline as recognition.
 * Full inventory: walls, rooms, furniture (name/size/pos), door geom, MEP layers.
 */
function resolveFloorplanVectorParseScript(): string {
  const candidates = [
    join(__dirname, 'floorplan-vector-parse.py'),
    join(__dirname, '..', '..', 'src', 'main', 'services', 'task-runtime', 'planner', 'floorplan-vector-parse.py'),
    join(
      __dirname,
      '..',
      '..',
      '..',
      '..',
      '..',
      'apps',
      'desktop',
      'src',
      'main',
      'services',
      'task-runtime',
      'planner',
      'floorplan-vector-parse.py',
    ),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return readFileSync(candidate, 'utf8')
  }
  throw new Error(
    `floorplan-vector-parse.py not found (searched: ${candidates.join(', ')})`,
  )
}

export function requestedFloorplanSourceForTask(task?: TaskPlanContext): string {
  const named = findFloorplanRelativePathForTask(task)
  if (named) return named
  return `${task?.goal ?? ''} ${task?.title ?? ''}`.trim()
}

export function floorplanParseBashCommand(
  reportMd = PARSE_REPORT_MD,
  reportJson = PARSE_REPORT_JSON,
  requestedSource = '',
): string {
  const script = resolveFloorplanVectorParseScript()
  const marker = '# === TOOLMAN_OUT_PATHS ==='
  if (!script.includes(marker)) {
    throw new Error('floorplan-vector-parse.py missing TOOLMAN_OUT_PATHS marker')
  }
  const [head, tail] = script.split(marker)
  return [
    "python3 <<'PY'",
    head.trimEnd(),
    marker,
    `OUT_MD = ${JSON.stringify(reportMd)}`,
    `OUT_JSON = ${JSON.stringify(reportJson)}`,
    `REQUESTED_SOURCE = ${JSON.stringify(requestedSource)}`,
    (tail ?? '').trimStart(),
    'PY',
  ].join('\n')
}

/**
 * Parse/extract goals must produce a vector recognition report.
 * Coarse import_source_pipeline alone is not enough.
 */
function planHasFloorplanParseBash(plan: TaskPlan): boolean {
  return plan.steps.some((step) => {
    if (step.tool?.toolName !== 'bash') return false
    const args = parseToolArgsJsonLenient(step.tool.argsJson || '{}')
    const command = typeof args.command === 'string' ? args.command : ''
    return /floorplan_parse_report|floorplan_parse\.json|ezdxf\.readfile|dwg2dxf|source_kind|tesseract/i.test(
      command,
    )
  })
}

function floorplanParseStep(task?: TaskPlanContext): TaskPlanStep {
  return {
    kind: 'tool',
    title: '识别平面图并生成确认报告',
    description:
      '按消息中的图纸文件名识别：DWG/DXF→dwg2dxf+ezdxf；图片/手绘/扫描→盘点+OCR并写出建模前置清单。写入 floorplan_parse_report.md；禁止把 coarse 壳当作识别完成。',
    tool: {
      toolName: 'bash',
      argsJson: stringifyToolArgs({
        command: floorplanParseBashCommand(
          PARSE_REPORT_MD,
          PARSE_REPORT_JSON,
          requestedFloorplanSourceForTask(task),
        ),
      }),
    },
  }
}

function floorplanImportId(task?: TaskPlanContext): string {
  return task?.id
    ? `review_${task.id.replace(/[^a-zA-Z0-9]/g, '').slice(0, 12)}`
    : 'review_floorplan'
}

function existingFloorplanImportId(task?: TaskPlanContext): string {
  const fallback = floorplanImportId(task)
  if (!task) return fallback
  try {
    const root = resolveTaskToolWorkingDirectory(task)
    if (!root) return fallback
    const model = readComposedDesignModel(join(root, 'design_model.json'))
    const metadata = model?.metadata && typeof model.metadata === 'object'
      ? (model.metadata as { import_id?: unknown })
      : undefined
    if (typeof metadata?.import_id === 'string' && metadata.import_id.trim()) {
      return metadata.import_id.trim()
    }
    for (const key of ['walls', 'openings', 'spaces']) {
      const collection = model?.[key]
      if (!collection || typeof collection !== 'object') continue
      for (const entity of Object.values(collection as Record<string, unknown>)) {
        if (!entity || typeof entity !== 'object') continue
        const source = (entity as { source?: { import_id?: unknown } }).source
        if (typeof source?.import_id === 'string' && source.import_id.trim()) {
          return source.import_id.trim()
        }
      }
    }
  } catch {
    return fallback
  }
  return fallback
}

function floorplanConstraintStep(task?: TaskPlanContext): TaskPlanStep {
  const projectPath = task ? resolveTaskToolWorkingDirectory(task) : '.'
  return {
    kind: 'tool',
    title: '校验图纸源约束',
    description:
      '对照 source constraints 检查墙、洞口和轮廓。约束未通过时继续复核，不创建 SketchUp 实体。',
    tool: {
      toolName: 'mcp__sketchup-mcp-server__validate_import_source_constraints',
      argsJson: stringifyToolArgs({
        project_path: projectPath,
        import_id: existingFloorplanImportId(task),
      }),
    },
  }
}

export function buildFloorplanParseRepairSteps(task?: TaskPlanContext): TaskPlanStep[] {
  const sourcePath = findFloorplanRelativePathForTask(task)
  const projectPath = task ? resolveTaskToolWorkingDirectory(task) : '.'
  const importId = floorplanImportId(task)
  const steps: TaskPlanStep[] = [floorplanParseStep(task)]
  if (sourcePath) {
    steps.push({
      kind: 'tool',
      title: '重新生成并校验 design_model.json',
      description:
        '按刚更新的识别结果重写 design_model.json，并执行几何 QA。此步骤只准备可审阅数据，不创建 SketchUp 实体。',
      tool: {
        toolName: 'mcp__sketchup-mcp-server__import_floorplan_to_model',
        argsJson: stringifyToolArgs({
          project_path: projectPath,
          source_path: sourcePath,
          import_id: importId,
          source_interpretation_path: SOURCE_INTERPRETATION_JSON,
          wall_height: 2500,
          wall_thickness: 120,
          overwrite: true,
        }),
      },
    })
    steps.push(floorplanConstraintStep(task))
  }
  steps.push({
    kind: 'tool',
    title: '复核导入阶段与图纸一致性',
    description: '调用导入复核，对照识别报告、几何 QA 和图纸预览，确认门、墙、房间和标注是否齐全。',
    tool: {
      toolName: 'mcp__sketchup-mcp-server__review_import_stages',
      argsJson: stringifyToolArgs({
        project_path: projectPath,
        import_id: importId,
      }),
    },
  })
  return steps
}

function taskSearchRoots(task?: TaskPlanContext): string[] {
  if (!task) return []
  const roots: string[] = []
  try {
    const wd = resolveTaskToolWorkingDirectory(task)
    if (wd?.trim()) roots.push(wd.trim())
  } catch {
    // ignore
  }
  const resolved =
    typeof task.metadata?.resolvedWorkingDirectory === 'string'
      ? task.metadata.resolvedWorkingDirectory.trim()
      : ''
  if (resolved) roots.push(resolved)
  if (task.workspaceRoot?.trim()) {
    roots.push(task.workspaceRoot.trim())
    const parent = task.workspaceRoot.match(/^(.*)\/\.toolman\/tasks(?:\/|$)/)?.[1]
    if (parent) roots.push(parent)
  }
  return [...new Set(roots.filter((root) => root && existsSync(root)))]
}

function floorplanParseReportExistsOnDisk(task?: TaskPlanContext): boolean {
  for (const root of taskSearchRoots(task)) {
    for (const rel of [PARSE_REPORT_MD, 'floorplan_parse_report.md']) {
      const path = join(root, rel)
      if (!existsSync(path)) continue
      try {
        if (statSync(path).size >= 40) return true
      } catch {
        continue
      }
    }
  }
  return false
}

function readVectorInterpretationInfo(task?: TaskPlanContext): VectorInterpretationInfo | null {
  for (const root of taskSearchRoots(task)) {
    for (const rel of [SOURCE_INTERPRETATION_JSON, 'source_interpretation.json']) {
      const absolutePath = join(root, rel)
      if (!existsSync(absolutePath)) continue
      try {
        const raw = JSON.parse(readFileSync(absolutePath, 'utf8')) as {
          walls?: unknown[]
          wall_candidates?: unknown[]
          scale?: { width?: unknown; depth?: unknown }
          space_candidates?: Array<{ footprint?: unknown[] }>
        }
        const walls = Array.isArray(raw.walls)
          ? raw.walls
          : Array.isArray(raw.wall_candidates)
            ? raw.wall_candidates
            : []
        if (walls.length < 4) continue
        const widthMm = Number(raw.scale?.width) || 6000
        const depthMm = Number(raw.scale?.depth) || 4000
        return {
          relativePath: rel.includes('/') ? rel : SOURCE_INTERPRETATION_JSON,
          absolutePath,
          wallCount: walls.length,
          widthMm,
          depthMm,
          wallHeightMm: 2500,
        }
      } catch {
        continue
      }
    }
  }
  return null
}

export function coerceSketchUpFloorplanParsePlan(
  plan: TaskPlan,
  goalText?: string,
  task?: TaskPlanContext,
): TaskPlan {
  const goal = (goalText ?? plan.goal ?? '').trim()
  if (!goal) return plan
  // Confirmed / continue-to-model: never re-open the recognition gate.
  if (looksLikeSketchUpContinueExecuteGoal(goal)) return plan

  const toolNames = plan.steps.map((step) => step.tool?.toolName ?? '').filter(Boolean)
  const hasImport = toolNames.some((name) =>
    /import_source_pipeline|import_floorplan_to_model/i.test(name),
  )
  const hasParseReport = planHasFloorplanParseBash(plan)
  const reportOnDisk = floorplanParseReportExistsOnDisk(task)
  const parseOnly = looksLikeSketchUpFloorplanParseOnlyGoal(goal)
  const parseGoal = looksLikeSketchUpFloorplanParseGoal(goal)
  // Already have a confirmable report on disk → do not force another recognition pass.
  if (reportOnDisk && !parseOnly) return plan
  // CAD modeling that already plans import must recognize the drawing first.
  const cadImportWithoutParse =
    looksLikeSketchUpCadGoal(goal) && hasImport && !hasParseReport && !reportOnDisk

  if (!parseGoal && !cadImportWithoutParse) return plan
  if ((hasParseReport || reportOnDisk) && !parseOnly) return plan

  if (parseOnly || (parseGoal && !toolNames.some((name) => /execute_project_model/i.test(name)))) {
    const steps: TaskPlanStep[] = [floorplanParseStep(task)]
    if (
      !parseOnly &&
      hasImport &&
      allowedHas(task, 'import_source_pipeline')
    ) {
      const prior = plan.steps.find((s) =>
        /import_source_pipeline/i.test(s.tool?.toolName ?? ''),
      )
      if (prior?.tool) steps.push(prior)
    }
    return {
      ...plan,
      goal: goal || plan.goal,
      summary: '平面图识别：矢量或图片/手绘 → 确认报告（coarse 导入不能替代）',
      steps,
    }
  }

  if (cadImportWithoutParse || (parseGoal && !hasParseReport && !reportOnDisk)) {
    return {
      ...plan,
      summary: plan.summary
        ? `${plan.summary}；先识别图纸再导入/落模`
        : '先识别平面图（矢量或图片），再导入/落模',
      steps: [floorplanParseStep(task), ...plan.steps],
    }
  }

  return plan
}

function mcp(tool: string): string {
  return encodeMcpToolName('sketchup-mcp-server', tool)
}

function hasSketchUpMcpTools(task?: TaskPlanContext): boolean {
  if (!task) return false
  try {
    return listPlannerToolNamesForTask(task).some((name) => /sketchup-mcp-server/i.test(name))
  } catch {
    return false
  }
}

function allowedHas(task: TaskPlanContext | undefined, shortName: string): boolean {
  if (!task) return false
  try {
    return listPlannerToolNamesForTask(task).some(
      (name) => name.includes('sketchup-mcp-server') && name.endsWith(`__${shortName}`),
    )
  } catch {
    return false
  }
}

/**
 * Drop invented “convert CAD then build SketchUp” scripts.
 * Allow read-only vector analysis (dwg2dxf / dwgread / ezdxf → report JSON/MD).
 */
export function looksLikeFantasyCadBash(command: string): boolean {
  const text = command.toLowerCase()
  if (!text.trim()) return true
  if (/build_sketchup_script|model_build\.rb|build_livingroom/.test(text)) return true
  if (/\bruby\b/.test(text) && /sketchup\.rb|sketchup/.test(text)) return true
  // LibreDWG / ezdxf analysis is the real parse path; keep it.
  if (/ezdxf|dwg2dxf|dwgread/.test(text)) return false
  if (/odafileconverter/.test(text)) return true
  return false
}

export function planUsesFantasyCadBash(plan: TaskPlan): boolean {
  return plan.steps.some((step) => {
    if (!step.tool?.toolName) return false
    const base = step.tool.toolName.includes('__')
      ? (step.tool.toolName.split('__').pop() ?? step.tool.toolName)
      : step.tool.toolName
    if (base.toLowerCase() !== 'bash') return false
    try {
      const args = JSON.parse(step.tool.argsJson) as { command?: unknown }
      return looksLikeFantasyCadBash(typeof args.command === 'string' ? args.command : '')
    } catch {
      return true
    }
  })
}

export function planHasSketchUpPhaseMarkers(plan: TaskPlan): boolean {
  const titles = plan.steps.map((step) => step.title)
  return titles.some((title) => /P1\s*桥接|阶段\s*1|su_phases/i.test(title))
}

function inventoryBashCommand(outputCsv: string): string {
  return [
    'python3 <<\'PY\'',
    'import csv, os',
    `out = ${JSON.stringify(outputCsv)}`,
    'os.makedirs(os.path.dirname(out) or ".", exist_ok=True)',
    "exts = {'.dwg','.dxf','.pdf','.png','.jpg','.jpeg','.webp','.tif','.tiff','.bmp','.skp'}",
    "rows = [['path','ext','size_kb']]",
    'for root, dirs, files in os.walk("."):',
    '    dirs[:] = [d for d in dirs if not d.startswith(".") and d not in {"node_modules","__pycache__"}]',
    '    for name in sorted(files):',
    '        if name.startswith(".") or name.startswith("~$"): continue',
    '        ext = os.path.splitext(name)[1].lower()',
    '        if ext not in exts: continue',
    '        path = os.path.join(root, name)',
    '        try: size = os.path.getsize(path)',
    '        except OSError: size = 0',
    "        rows.append([path.replace('\\\\','/'), ext, f'{size/1024:.1f}'])",
    "with open(out, 'w', newline='', encoding='utf-8-sig') as fp:",
    '    csv.writer(fp).writerows(rows)',
    "print(f'已写入 {out}，共 {len(rows)-1} 个候选')",
    'PY',
  ].join('\n')
}

function fitOutBriefCommand(path: string, goal: string): string {
  return [
    'python3 <<\'PY\'',
    'import os',
    `out = ${JSON.stringify(path)}`,
    `goal = ${JSON.stringify(goal)}`,
    'os.makedirs(os.path.dirname(out) or ".", exist_ok=True)',
    'text = "\\n".join([',
    '  "# SketchUp 软装/灯具阶段（可单独重跑）",',
    '  "",',
    '  "## 目标",',
    '  goal,',
    '  "",',
    '  "## 建议顺序",',
    '  "1. 确认围护与门窗已验收",',
    '  "2. 按图纸放置家具/设备（优先组件库，其次 create_box 占位）",',
    '  "3. 灯具与五金",',
    '  "4. 材质与相机视图",',
    '  "5. capture_design / get_scene_info 验收",',
    '  "",',
    '  "本步仅写入清单，不改模型；改完清单后可重跑后续建模步骤。",',
    '])',
    "open(out,'w',encoding='utf-8').write(text+'\\n')",
    'print("已写入 "+out)',
    'PY',
  ].join('\n')
}

/**
 * Fixed SketchUp long-task phases (professional interior workflow).
 * Each step is self-contained so it can be retried / re-run alone.
 */
export function buildSketchUpPhasedPlan(
  goal: string,
  task?: TaskPlanContext,
): TaskPlan | null {
  if (!hasSketchUpMcpTools(task)) return null
  const organizeOnly = looksLikeSketchUpOrganizeOnly(goal)
  // Organize-only requests often omit the word "建模"; still treat as SketchUp work.
  if (!organizeOnly && !looksLikeSketchUpGoal(goal)) return null

  const workspaceRoot = task ? resolveTaskToolWorkingDirectory(task) : ''
  const projectPath = workspaceRoot || '.'
  const sourcePath = workspaceRoot ? findFirstFloorplanRelativePath(workspaceRoot) : null
  const cad = looksLikeSketchUpCadGoal(goal)
  const fitOut = looksLikeSketchUpInteriorFitOutGoal(goal)
  const inventoryCsv = `${PHASE_DIR}/01_inventory.csv`
  const fitOutBrief = `${PHASE_DIR}/06_fitout_brief.md`

  // Grouping/Outliner / rename-style asks — never restart import / P1–P8 rebuild.
  // Keep a single organize tool step (no bridge/scene tax) so edits stay cheap.
  if (organizeOnly) {
    const steps: TaskPlanStep[] = []
    if (allowedHas(task, 'organize_project_entities')) {
      steps.push({
        kind: 'tool',
        title: 'P5 三级分组',
        description:
          '按原有名称/类型写入 Outliner 三级群组（by_category，不改叶子名）。可单独重跑；force=true。',
        tool: {
          toolName: mcp('organize_project_entities'),
          argsJson: stringifyToolArgs({
            project_path: projectPath,
            scheme: 'by_category',
            max_depth: 3,
            include_structure: true,
            force: true,
            dry_run: false,
            use_scene_fallback: true,
          }),
        },
      })
    }
    return {
      goal: goal.trim(),
      summary: '仅整理 Outliner 三级分组（不重建模型，跳过 P1–P4/P6–P8）',
      steps,
    }
  }

  const steps: TaskPlanStep[] = [
    {
      kind: 'tool',
      title: 'P1 桥接检查',
      description: '确认 SuBridge 可用；失败则只重跑本步。',
      tool: {
        toolName: mcp('get_bridge_info'),
        argsJson: stringifyToolArgs({}),
      },
    },
  ]

  if (cad || sourcePath) {
    steps.push({
      kind: 'tool',
      title: 'P2 图纸盘点',
      description: `列出工作区图纸候选到 ${inventoryCsv}；可单独重跑。`,
      tool: {
        toolName: 'bash',
        argsJson: stringifyToolArgs({ command: inventoryBashCommand(inventoryCsv) }),
      },
    })
  }

  if (sourcePath && allowedHas(task, 'import_source_pipeline')) {
    const vectorSource = /\.(dxf|dwg)$/i.test(sourcePath)
    // Vector CAD → request standard; raster/scan stays coarse + explicit quality flag in description.
    const importMode = vectorSource ? 'standard' : 'coarse'
    const defaultImportId = 'import_001'
    steps.push({
      kind: 'tool',
      title: 'P3 导入 design_model（围护）',
      description: vectorSource
        ? `矢量源导入（mode=${importMode}，import_id=${defaultImportId}）；保留质量旗标。`
        : `光栅/扫描源 coarse 导入（mode=${importMode}，import_id=${defaultImportId}）；需人工校对。`,
      tool: {
        toolName: mcp('import_source_pipeline'),
        argsJson: stringifyToolArgs({
          project_path: projectPath,
          source_path: sourcePath,
          import_id: defaultImportId,
          mode: importMode,
          overwrite: true,
        }),
      },
    })
    if (allowedHas(task, 'review_import_stages')) {
      steps.push({
        kind: 'tool',
        title: 'P3b 导入阶段复查',
        description: `review_import_stages(import_id=${defaultImportId})；证据环最小校验。`,
        tool: {
          toolName: mcp('review_import_stages'),
          argsJson: stringifyToolArgs({
            project_path: projectPath,
            import_id: defaultImportId,
          }),
        },
      })
    }
    steps.push({
      kind: 'tool',
      title: 'P4 围护落模到 SketchUp',
      description: 'execute_project_model；clean_before_execute 避免叠加上次几何。可单独重跑。',
      tool: {
        toolName: mcp('execute_project_model'),
        argsJson: stringifyToolArgs({
          project_path: projectPath,
          clean_before_execute: true,
        }),
      },
    })
  } else if (allowedHas(task, 'build_and_execute_rectangular_space')) {
    steps.push({
      kind: 'tool',
      title: 'P3 快速空间落模',
      description: '无可用图纸时建矩形空间；可按目标尺寸改参后重跑本步。',
      tool: {
        toolName: mcp('build_and_execute_rectangular_space'),
        argsJson: stringifyToolArgs({
          project_path: projectPath,
          width: 4000,
          depth: 5000,
          height: 3000,
        }),
      },
    })
  } else if (allowedHas(task, 'create_rectangular_room')) {
    steps.push({
      kind: 'tool',
      title: 'P3 创建矩形房间壳',
      tool: {
        toolName: mcp('create_rectangular_room'),
        argsJson: stringifyToolArgs({
          width: 4000,
          depth: 5000,
          height: 2800,
        }),
      },
    })
  } else {
    steps.push({
      kind: 'tool',
      title: 'P2 列出工作区',
      tool: {
        toolName: 'fs_list',
        argsJson: stringifyToolArgs({ path: '.' }),
      },
    })
  }

  // ≤3 conceptual levels: 准备(P1-P2) → 落模(P3-P4) → 整理验收(P5-P7).
  // Keep each tool step short (<~3 min) and avoid dry-run/duplicate scene checks.
  if (allowedHas(task, 'organize_project_entities')) {
    steps.push({
      kind: 'tool',
      title: 'P5 三级分组',
      description:
        '按 大类→种类→细类 写入 Outliner（保留原有组件名）。单步完成；force=true。',
      tool: {
        toolName: mcp('organize_project_entities'),
        argsJson: stringifyToolArgs({
          project_path: projectPath,
          scheme: 'by_category',
          max_depth: 3,
          include_structure: true,
          force: true,
          dry_run: false,
          use_scene_fallback: true,
        }),
      },
    })
  }

  steps.push({
    kind: 'tool',
    title: 'P6 场景验收',
    description: '读取场景摘要（实体数/包围盒/图层），作为建模结果写入消息。',
    tool: {
      toolName: mcp('get_scene_info'),
      argsJson: stringifyToolArgs({}),
    },
  })

  if (allowedHas(task, 'capture_design')) {
    steps.push({
      kind: 'tool',
      title: 'P7 截图存档（可选）',
      description: '捕获当前视图；失败可跳过，不阻断任务完成。',
      tool: {
        toolName: mcp('capture_design'),
        argsJson: stringifyToolArgs({
          output_path: 'p7_capture.png',
          width: 1920,
          height: 1080,
        }),
      },
    })
  }

  if (fitOut) {
    steps.push({
      kind: 'tool',
      title: 'P8 软装清单（可重跑）',
      description: '写入家具/灯具/五金阶段清单，不改模型。',
      tool: {
        toolName: 'bash',
        argsJson: stringifyToolArgs({ command: fitOutBriefCommand(fitOutBrief, goal) }),
      },
    })
  }

  return {
    goal,
    summary: sourcePath
      ? `SketchUp 三级阶段：准备 → 导入 ${sourcePath}/落模 → 分组/验收${fitOut ? '/软装清单' : ''}`
      : `SketchUp 三级阶段：准备 → 落模 → 分组/验收${fitOut ? '/软装清单' : ''}`,
    steps,
  }
}

/** @deprecated Use buildSketchUpPhasedPlan */
export function buildSketchUpCadImportPlan(
  goal: string,
  task?: TaskPlanContext,
): TaskPlan | null {
  return buildSketchUpPhasedPlan(goal, task)
}

function projectPathForPatch(plan: TaskPlan): string {
  for (const step of plan.steps) {
    if (!step.tool) continue
    const args = parseToolArgsJsonLenient(step.tool.argsJson || '{}')
    if (typeof args.project_path === 'string' && args.project_path.trim()) {
      return args.project_path.trim()
    }
  }
  return '.'
}

/** Normalize capture + organize + import args; always rewrite broken argsJson to valid JSON. */
export function patchSketchUpPlanToolArgs(plan: TaskPlan, task?: TaskPlanContext): TaskPlan {
  const fallbackProjectPath = projectPathForPatch(plan)
  const floorplan = findFloorplanRelativePathForTask(task)

  return {
    ...plan,
    steps: plan.steps.map((step) => {
      const toolName = step.tool?.toolName ?? ''
      if (!step.tool) return step
      const args = parseToolArgsJsonLenient(step.tool.argsJson || '{}')
      const short = shortToolName(toolName).toLowerCase()

      if (/^(create_door|create_window)$/.test(short)) {
        const along =
          (typeof args.position_x === 'number' ? args.position_x : null) ??
          (typeof args.left_offset === 'number' ? args.left_offset : null) ??
          (typeof args.offset === 'number' ? args.offset : null) ??
          1000
        const patched: Record<string, unknown> = {
          ...args,
          position_x: along,
          position_y: typeof args.position_y === 'number' ? args.position_y : 0,
        }
        // Agents invent right_offset; bridge only accepts position_x from wall start.
        delete patched.right_offset
        if (short === 'create_door') {
          patched.width = typeof args.width === 'number' ? args.width : 900
          patched.height = typeof args.height === 'number' ? args.height : 2100
          patched.swing_direction =
            typeof args.swing_direction === 'string' && args.swing_direction.trim()
              ? args.swing_direction
              : 'left'
        } else {
          patched.width = typeof args.width === 'number' ? args.width : 1200
          patched.height = typeof args.height === 'number' ? args.height : 1000
          patched.sill_height = typeof args.sill_height === 'number' ? args.sill_height : 900
        }
        return {
          ...step,
          tool: {
            ...step.tool,
            argsJson: stringifyToolArgs(patched),
          },
        }
      }

      if (/organize_project_entities/i.test(toolName)) {
        return {
          ...step,
          tool: {
            ...step.tool,
            argsJson: stringifyToolArgs({
              ...args,
              project_path:
                typeof args.project_path === 'string' && args.project_path.trim()
                  ? args.project_path
                  : fallbackProjectPath,
              scheme: typeof args.scheme === 'string' ? args.scheme : 'by_category',
              max_depth: typeof args.max_depth === 'number' ? args.max_depth : 3,
              include_structure: args.include_structure !== false,
              force: true,
              dry_run: false,
              use_scene_fallback: args.use_scene_fallback !== false,
            }),
          },
        }
      }

      if (/list_project_components/i.test(toolName)) {
        return {
          ...step,
          tool: {
            ...step.tool,
            argsJson: stringifyToolArgs({
              ...args,
              project_path:
                typeof args.project_path === 'string' && args.project_path.trim()
                  ? args.project_path
                  : fallbackProjectPath,
            }),
          },
        }
      }

      if (
        /^(import_source_pipeline|prepare_import_source|register_import_source|import_floorplan_to_model)$/.test(
          short,
        )
      ) {
        const sourcePath =
          (typeof args.source_path === 'string' && args.source_path.trim()
            ? args.source_path.trim()
            : null) ||
          (typeof args.source_file === 'string' && args.source_file.trim()
            ? args.source_file.trim()
            : null) ||
          floorplan
        const patched: Record<string, unknown> = {
          ...args,
          project_path:
            typeof args.project_path === 'string' && args.project_path.trim()
              ? args.project_path
              : fallbackProjectPath,
          ...(sourcePath ? { source_path: sourcePath } : {}),
          import_id:
            typeof args.import_id === 'string' && args.import_id.trim()
              ? args.import_id.trim()
              : 'import_001',
        }
        const interpretation = readVectorInterpretationInfo(task)
        if (short === 'import_floorplan_to_model') {
          if (
            interpretation &&
            !(typeof args.source_interpretation_path === 'string' && args.source_interpretation_path.trim())
          ) {
            patched.source_interpretation_path = interpretation.relativePath
          }
          if (interpretation && typeof args.wall_height !== 'number') {
            patched.wall_height = interpretation.wallHeightMm
          }
          if (interpretation && typeof args.width !== 'number') {
            patched.width = interpretation.widthMm
          }
          if (interpretation && typeof args.depth !== 'number') {
            patched.depth = interpretation.depthMm
          }
          patched.overwrite = args.overwrite !== false
        } else {
          patched.mode =
            typeof args.mode === 'string' && args.mode.trim()
              ? args.mode
              : sourcePath && /\.(dxf|dwg)$/i.test(sourcePath)
                ? 'standard'
                : 'coarse'
          patched.overwrite = args.overwrite !== false
        }
        return {
          ...step,
          tool: {
            ...step.tool,
            argsJson: stringifyToolArgs(patched),
          },
        }
      }

      if (/generate_source_interpretation/i.test(toolName)) {
        return {
          ...step,
          tool: {
            ...step.tool,
            argsJson: stringifyToolArgs({
              ...args,
              project_path:
                typeof args.project_path === 'string' && args.project_path.trim()
                  ? args.project_path
                  : fallbackProjectPath,
              import_id:
                typeof args.import_id === 'string' && args.import_id.trim()
                  ? args.import_id.trim()
                  : 'import_001',
            }),
          },
        }
      }

      if (/execute_project_model/i.test(toolName)) {
        return {
          ...step,
          tool: {
            ...step.tool,
            argsJson: stringifyToolArgs({
              ...args,
              project_path:
                typeof args.project_path === 'string' && args.project_path.trim()
                  ? args.project_path
                  : fallbackProjectPath,
              clean_before_execute: args.clean_before_execute !== false,
            }),
          },
        }
      }

      if (/capture_design/i.test(toolName)) {
        if (typeof args.output_path === 'string' && args.output_path.trim()) {
          return {
            ...step,
            tool: { ...step.tool, argsJson: repairToolArgsJson(args) },
          }
        }
        return {
          ...step,
          tool: {
            ...step.tool,
            argsJson: stringifyToolArgs({
              ...args,
              output_path: 'p7_capture.png',
              width: typeof args.width === 'number' ? args.width : 1920,
              height: typeof args.height === 'number' ? args.height : 1080,
            }),
          },
        }
      }

      // Always persist repaired JSON so downstream never sees illegal argsJson.
      return {
        ...step,
        tool: { ...step.tool, argsJson: repairToolArgsJson(args) },
      }
    }),
  }
}

function shortToolName(toolName: string | undefined): string {
  if (!toolName) return ''
  return toolName.includes('__') ? (toolName.split('__').pop() ?? toolName) : toolName
}

function stripBranchForbiddenImportTools(plan: TaskPlan): TaskPlan {
  const forbidden = new Set(
    SKETCHUP_BRANCH_FORBIDDEN_TOOLS.map((name) => name.toLowerCase()),
  )
  return {
    ...plan,
    steps: plan.steps.filter((step) => {
      const short = shortToolName(step.tool?.toolName).toLowerCase()
      return !forbidden.has(short)
    }),
  }
}

/**
 * Ensure trunk import extract/review steps carry import_id when a prior step produced one,
 * or when args already have a usable import_id-like field.
 */
function ensureImportIdOnExtractSteps(plan: TaskPlan): TaskPlan {
  let lastImportId: string | null = null
  const steps = plan.steps.map((step) => {
    if (!step.tool?.toolName) return step
    const short = shortToolName(step.tool.toolName).toLowerCase()
    const args = parseToolArgsJsonLenient(step.tool.argsJson || '{}')
    if (typeof args.import_id === 'string' && args.import_id.trim()) {
      lastImportId = args.import_id.trim()
    }
    if (
      /^(extract_floorplan_source|review_import_stages|validate_import_source_constraints|review_model_against_import_source)$/.test(
        short,
      )
    ) {
      if ((!args.import_id || !String(args.import_id).trim()) && lastImportId) {
        return {
          ...step,
          tool: {
            ...step.tool,
            argsJson: stringifyToolArgs({ ...args, import_id: lastImportId }),
          },
        }
      }
    }
    if (/^(register_import_source|prepare_import_source|import_source_pipeline)$/.test(short)) {
      // Prefer pipeline which returns import_id; leave as-is but remember placeholder chain.
      if (typeof args.import_id === 'string' && args.import_id.trim()) {
        lastImportId = args.import_id.trim()
      }
    }
    return step
  })
  return { ...plan, steps }
}

const UNCONFIRMED_FLOORPLAN_EXECUTE_RE =
  /execute_project_model|build_and_execute_rectangular_space|create_rectangular_room/i

/**
 * Floorplan goals may not落模 until the user confirms the recognition report.
 * Strips execute tools only — does not invent a replacement workflow.
 */
export function gateUnconfirmedFloorplanExecute(plan: TaskPlan): TaskPlan {
  const goal = (plan.goal ?? '').trim()
  if (!goal) return plan
  const floorplan = looksLikeSketchUpCadGoal(goal) || looksLikeSketchUpFloorplanParseGoal(goal)
  if (!floorplan || looksLikeSketchUpContinueExecuteGoal(goal)) return plan
  const steps = plan.steps.filter(
    (step) => !UNCONFIRMED_FLOORPLAN_EXECUTE_RE.test(step.tool?.toolName ?? ''),
  )
  if (steps.length === plan.steps.length) return plan
  return {
    ...plan,
    summary: plan.summary
      ? `${plan.summary}；未确认识别报告前已去掉落模`
      : '未确认识别报告前不落模',
    steps,
  }
}

/**
 * A parse-only goal must run the canonical vector parser.
 * Listing the folder and pasting an existing report keeps merged room names
 * (two 次卧 collapsed into one).
 */
export function buildConfirmedFloorplanExecutePlan(goal: string): TaskPlan {
  return {
    goal,
    summary: '已确认识别报告，执行落模',
    steps: [
      {
        kind: 'tool',
        title: '围护落模到 SketchUp',
        description: '确认后的 execute_project_model。',
        tool: {
          toolName: 'mcp__sketchup-mcp-server__execute_project_model',
          argsJson: stringifyToolArgs({ project_path: '.', clean_before_execute: true }),
        },
      },
      {
        kind: 'tool',
        title: '按类型整理 Outliner',
        description: '落模后按类别整理实体。',
        tool: {
          toolName: 'mcp__sketchup-mcp-server__organize_project_entities',
          argsJson: stringifyToolArgs({
            project_path: '.',
            scheme: 'by_category',
            max_depth: 3,
            include_structure: true,
            force: true,
            dry_run: false,
            use_scene_fallback: true,
          }),
        },
      },
      {
        kind: 'tool',
        title: '场景验收',
        tool: {
          toolName: 'mcp__sketchup-mcp-server__get_scene_info',
          argsJson: stringifyToolArgs({}),
        },
      },
    ],
  }
}

export function buildParsedFurniturePlacementPlan(
  goal: string,
  task?: TaskPlanContext,
): TaskPlan {
  const projectPath = task ? resolveTaskToolWorkingDirectory(task) || '.' : '.'
  return {
    goal,
    summary: '按已解析的家具数据布置到现有模型，不重新解析图纸，不改墙体。',
    steps: [
      {
        kind: 'tool',
        title: '按解析数据布置家具',
        description:
          '读取 design_furniture.json 中已对齐的家具，按名称、尺寸和位置放入 SketchUp。已放置的家具不重复创建。',
        tool: {
          toolName: 'mcp__sketchup-mcp-server__place_parsed_furniture',
          argsJson: stringifyToolArgs({ project_path: projectPath }),
        },
      },
      {
        kind: 'tool',
        title: '场景验收',
        tool: {
          toolName: 'mcp__sketchup-mcp-server__get_scene_info',
          argsJson: stringifyToolArgs({}),
        },
      },
    ],
  }
}

type FloorPoint = { x: number; y: number }

const FLOOR_POINT_TOLERANCE_MM = 1

function readFootprintPoints(footprint: unknown): FloorPoint[] | null {
  if (!Array.isArray(footprint) || footprint.length < 3) return null
  const points: FloorPoint[] = []
  for (const point of footprint) {
    if (!Array.isArray(point) || point.length < 2) return null
    const x = Number(point[0])
    const y = Number(point[1])
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null
    points.push({ x, y })
  }
  return points
}

function sameFloorPoint(a: FloorPoint, b: FloorPoint): boolean {
  return Math.hypot(a.x - b.x, a.y - b.y) <= FLOOR_POINT_TOLERANCE_MM
}

function crossFloor(a: FloorPoint, b: FloorPoint, c: FloorPoint): number {
  return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x)
}

function cleanFootprint(points: FloorPoint[]): FloorPoint[] {
  const cleaned: FloorPoint[] = []
  for (const point of points) {
    const prev = cleaned[cleaned.length - 1]
    if (prev && sameFloorPoint(prev, point)) continue
    cleaned.push(point)
  }
  if (cleaned.length > 1 && sameFloorPoint(cleaned[0]!, cleaned[cleaned.length - 1]!)) {
    cleaned.pop()
  }
  const withoutCollinear: FloorPoint[] = []
  for (let i = 0; i < cleaned.length; i += 1) {
    const prev = cleaned[(i - 1 + cleaned.length) % cleaned.length]!
    const curr = cleaned[i]!
    const next = cleaned[(i + 1) % cleaned.length]!
    if (Math.abs(crossFloor(prev, curr, next)) <= FLOOR_POINT_TOLERANCE_MM) continue
    withoutCollinear.push(curr)
  }
  return withoutCollinear.length >= 3 ? withoutCollinear : cleaned
}

function footprintArea(points: FloorPoint[]): number {
  let sum = 0
  for (let i = 0; i < points.length; i += 1) {
    const a = points[i]!
    const b = points[(i + 1) % points.length]!
    sum += a.x * b.y - b.x * a.y
  }
  return Math.abs(sum) / 2
}

function floorContourSteps(label: string, points: FloorPoint[], thickness: number): TaskPlanStep[] {
  return [
    {
      kind: 'tool',
      title: `绘制地面 ${label} 轮廓`,
      description: `用直线沿墙内轮廓画闭合线，门和落地洞口的分界在墙中心，标高 0。`,
      tool: {
        toolName: 'mcp__sketchup-mcp-server__create_line',
        argsJson: stringifyToolArgs({
          points: points.map((point) => [point.x, point.y, 0]),
          closed: true,
          layer: 'Floors',
          name: `地面_${label}`,
        }),
      },
    },
    {
      kind: 'tool',
      title: `拉伸地面 ${label}`,
      description: `把刚画好的轮廓向下拉伸 ${thickness} mm，顶面留在 0。`,
      tool: {
        toolName: 'mcp__sketchup-mcp-server__push_pull',
        argsJson: stringifyToolArgs({
          entity_ids: ['__RESOLVE__'],
          distance: thickness,
        }),
      },
    },
  ]
}

type FloorEndCut = {
  left: FloorPoint
  right: FloorPoint
}

type FloorWall = {
  id: string
  ax: number
  ay: number
  bx: number
  by: number
  thickness: number
  alignment: string
  startCut?: FloorEndCut
  endCut?: FloorEndCut
}

type FloorDoor = {
  wallId: string
  offset: number
  width: number
}

function floorDesignModel(projectPath: string, task?: TaskPlanContext): Record<string, unknown> | null {
  const direct = readComposedDesignModel(join(projectPath, 'design_model.json'))
  if (direct?.walls && typeof direct.walls === 'object' && Object.keys(direct.walls as object).length > 0) {
    return direct
  }
  const alt = designModelPathForTask(task)
  if (alt) return readComposedDesignModel(alt) ?? direct
  return direct
}

function readFloorWalls(model: Record<string, unknown> | null): FloorWall[] {
  const walls = model?.walls
  if (!walls || typeof walls !== 'object') return []
  const out: FloorWall[] = []
  for (const [id, raw] of Object.entries(walls as Record<string, unknown>)) {
    if (!raw || typeof raw !== 'object') continue
    const wall = raw as { path?: unknown; thickness?: unknown; alignment?: unknown; end_cuts?: unknown }
    if (!Array.isArray(wall.path) || wall.path.length < 2) continue
    const start = wall.path[0]
    const end = wall.path[wall.path.length - 1]
    if (!Array.isArray(start) || !Array.isArray(end)) continue
    const ax = Number(start[0])
    const ay = Number(start[1])
    const bx = Number(end[0])
    const by = Number(end[1])
    const thickness = Number(wall.thickness)
    if (![ax, ay, bx, by, thickness].every(Number.isFinite) || thickness <= 0) continue
    if (Math.hypot(bx - ax, by - ay) < 1) continue
    const cuts = readFloorEndCuts(wall.end_cuts)
    out.push({
      id,
      ax,
      ay,
      bx,
      by,
      thickness,
      alignment: typeof wall.alignment === 'string' ? wall.alignment : 'center',
      startCut: cuts.start,
      endCut: cuts.end,
    })
  }
  return out
}

function readFloorEndCutPoint(value: unknown): FloorPoint | null {
  if (!Array.isArray(value) || value.length < 2) return null
  const x = Number(value[0])
  const y = Number(value[1])
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null
  return { x, y }
}

function readFloorEndCuts(raw: unknown): { start?: FloorEndCut; end?: FloorEndCut } {
  if (!raw || typeof raw !== 'object') return {}
  const cuts = raw as { start?: unknown; end?: unknown }
  const read = (value: unknown): FloorEndCut | undefined => {
    if (!Array.isArray(value) || value.length < 2) return undefined
    const left = readFloorEndCutPoint(value[0])
    const right = readFloorEndCutPoint(value[1])
    if (!left || !right) return undefined
    return { left, right }
  }
  return { start: read(cuts.start), end: read(cuts.end) }
}

function obliqueEndAt(wall: FloorWall, point: FloorPoint): FloorEndCut | null {
  const dx = wall.bx - wall.ax
  const dy = wall.by - wall.ay
  const length = Math.hypot(dx, dy)
  if (length < 1) return null
  const t = ((point.x - wall.ax) * dx + (point.y - wall.ay) * dy) / length
  const slack = wall.thickness
  if (wall.startCut && t <= 2 && t >= -slack) return wall.startCut
  if (wall.endCut && t >= length - 2 && t <= length + slack) return wall.endCut
  return null
}

function roomSideEndCorner(wall: FloorWall, cut: FloorEndCut, polygon: FloorPoint[]): FloorPoint {
  const normal = wallInteriorNormal(wall, polygon)
  const length = Math.hypot(wall.bx - wall.ax, wall.by - wall.ay) || 1
  const left = { x: -(wall.by - wall.ay) / length, y: (wall.bx - wall.ax) / length }
  if (left.x * normal.x + left.y * normal.y >= 0) return cut.left
  return cut.right
}

function obliqueFloorPoint(
  wall: FloorWall,
  center: FloorPoint,
  polygon: FloorPoint[],
  onCenterline: boolean,
): FloorPoint | null {
  const cut = obliqueEndAt(wall, center)
  if (!cut) return null
  if (!onCenterline) return roomSideEndCorner(wall, cut, polygon)
  return lineIntersection({ x: wall.ax, y: wall.ay }, { x: wall.bx, y: wall.by }, cut.left, cut.right)
}

function readFloorDoors(model: Record<string, unknown> | null): FloorDoor[] {
  const openings = model?.openings
  if (!openings || typeof openings !== 'object') return []
  const out: FloorDoor[] = []
  for (const raw of Object.values(openings as Record<string, unknown>)) {
    if (!raw || typeof raw !== 'object') continue
    const opening = raw as { type?: unknown; host_wall?: unknown; offset?: unknown; width?: unknown }
    const sill = Number((opening as { sill_height?: unknown }).sill_height)
    const floorLevelOpening =
      opening.type === 'door' ||
      (opening.type === 'opening' && (!Number.isFinite(sill) || sill <= 0))
    if (!floorLevelOpening) continue
    if (typeof opening.host_wall !== 'string') continue
    const offset = Number(opening.offset)
    const width = Number(opening.width)
    if (!Number.isFinite(offset) || !Number.isFinite(width) || width <= 0) continue
    out.push({ wallId: opening.host_wall, offset, width })
  }
  return out
}

function signedFloorArea(points: FloorPoint[]): number {
  let sum = 0
  for (let i = 0; i < points.length; i += 1) {
    const a = points[i]!
    const b = points[(i + 1) % points.length]!
    sum += a.x * b.y - b.x * a.y
  }
  return sum / 2
}

function pointInFloorPolygon(point: FloorPoint, polygon: FloorPoint[]): boolean {
  let inside = false
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i, i += 1) {
    const a = polygon[i]!
    const b = polygon[j]!
    const crosses =
      a.y > point.y !== b.y > point.y &&
      point.x < ((b.x - a.x) * (point.y - a.y)) / (b.y - a.y || 1e-9) + a.x
    if (crosses) inside = !inside
  }
  return inside
}

function distanceToSegment(point: FloorPoint, wall: FloorWall): number {
  const dx = wall.bx - wall.ax
  const dy = wall.by - wall.ay
  const length2 = dx * dx + dy * dy
  const t = Math.max(0, Math.min(1, ((point.x - wall.ax) * dx + (point.y - wall.ay) * dy) / length2))
  return Math.hypot(point.x - (wall.ax + dx * t), point.y - (wall.ay + dy * t))
}

function matchFloorWall(a: FloorPoint, b: FloorPoint, walls: FloorWall[]): FloorWall | null {
  const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }
  const edgeLen = Math.hypot(b.x - a.x, b.y - a.y)
  if (edgeLen < 1) return null
  const ex = (b.x - a.x) / edgeLen
  const ey = (b.y - a.y) / edgeLen
  let best: FloorWall | null = null
  let bestDist = Infinity
  for (const wall of walls) {
    const wallLen = Math.hypot(wall.bx - wall.ax, wall.by - wall.ay)
    const parallel = Math.abs(ex * ((wall.bx - wall.ax) / wallLen) + ey * ((wall.by - wall.ay) / wallLen))
    if (parallel < 0.98) continue
    const dist = distanceToSegment(mid, wall)
    if (dist > wall.thickness / 2 + 120) continue
    if (dist < bestDist) {
      best = wall
      bestDist = dist
    }
  }
  return best
}

function innerFaceDistance(wall: FloorWall): number {
  if (wall.alignment === 'inner') return 0
  if (wall.alignment === 'outer') return wall.thickness
  return wall.thickness / 2
}

function edgeInteriorNormal(a: FloorPoint, b: FloorPoint, polygon: FloorPoint[]): FloorPoint {
  const length = Math.hypot(b.x - a.x, b.y - a.y) || 1
  const left = { x: -(b.y - a.y) / length, y: (b.x - a.x) / length }
  const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }
  const probe = { x: mid.x + left.x * 8, y: mid.y + left.y * 8 }
  if (pointInFloorPolygon(probe, polygon)) return left
  return { x: -left.x, y: -left.y }
}

function doorCutsOnEdge(
  a: FloorPoint,
  b: FloorPoint,
  wall: FloorWall,
  doors: FloorDoor[],
): Array<{ t0: number; t1: number }> {
  const edgeLen = Math.hypot(b.x - a.x, b.y - a.y)
  const ex = (b.x - a.x) / edgeLen
  const ey = (b.y - a.y) / edgeLen
  const wallLen = Math.hypot(wall.bx - wall.ax, wall.by - wall.ay)
  const wx = (wall.bx - wall.ax) / wallLen
  const wy = (wall.by - wall.ay) / wallLen
  const cuts: Array<{ t0: number; t1: number }> = []
  for (const door of doors) {
    if (door.wallId !== wall.id) continue
    const p0 = { x: wall.ax + wx * door.offset, y: wall.ay + wy * door.offset }
    const p1 = {
      x: wall.ax + wx * (door.offset + door.width),
      y: wall.ay + wy * (door.offset + door.width),
    }
    const tA = (p0.x - a.x) * ex + (p0.y - a.y) * ey
    const tB = (p1.x - a.x) * ex + (p1.y - a.y) * ey
    const t0 = Math.max(0, Math.min(tA, tB))
    const t1 = Math.min(edgeLen, Math.max(tA, tB))
    if (t1 - t0 > 1) cuts.push({ t0, t1 })
  }
  return cuts.sort((left, right) => left.t0 - right.t0)
}

function pointOnEdge(a: FloorPoint, b: FloorPoint, t: number): FloorPoint {
  const length = Math.hypot(b.x - a.x, b.y - a.y) || 1
  return { x: a.x + ((b.x - a.x) * t) / length, y: a.y + ((b.y - a.y) * t) / length }
}

function offsetPoint(point: FloorPoint, normal: FloorPoint, distance: number): FloorPoint {
  return { x: point.x + normal.x * distance, y: point.y + normal.y * distance }
}

function projectToWallCenter(point: FloorPoint, wall: FloorWall): FloorPoint {
  const dx = wall.bx - wall.ax
  const dy = wall.by - wall.ay
  const length2 = dx * dx + dy * dy
  const t = length2 === 0 ? 0 : ((point.x - wall.ax) * dx + (point.y - wall.ay) * dy) / length2
  return { x: wall.ax + dx * t, y: wall.ay + dy * t }
}

function wallInteriorNormal(wall: FloorWall, polygon: FloorPoint[]): FloorPoint {
  const length = Math.hypot(wall.bx - wall.ax, wall.by - wall.ay) || 1
  const left = { x: -(wall.by - wall.ay) / length, y: (wall.bx - wall.ax) / length }
  const mid = { x: (wall.ax + wall.bx) / 2, y: (wall.ay + wall.by) / 2 }
  const center = polygon.reduce(
    (sum, point) => ({ x: sum.x + point.x, y: sum.y + point.y }),
    { x: 0, y: 0 },
  )
  const toRoom = {
    x: center.x / polygon.length - mid.x,
    y: center.y / polygon.length - mid.y,
  }
  if (left.x * toRoom.x + left.y * toRoom.y >= 0) return left
  return { x: -left.x, y: -left.y }
}

function lineIntersection(
  a: FloorPoint,
  b: FloorPoint,
  c: FloorPoint,
  d: FloorPoint,
): FloorPoint | null {
  const dx1 = b.x - a.x
  const dy1 = b.y - a.y
  const dx2 = d.x - c.x
  const dy2 = d.y - c.y
  const det = dx1 * dy2 - dy1 * dx2
  if (Math.abs(det) < 1e-6) return null
  const t = ((c.x - a.x) * dy2 - (c.y - a.y) * dx2) / det
  return { x: a.x + dx1 * t, y: a.y + dy1 * t }
}

function pointOnLine(point: FloorPoint, a: FloorPoint, b: FloorPoint): boolean {
  const length = Math.hypot(b.x - a.x, b.y - a.y)
  if (length < 1) return sameFloorPoint(point, a)
  const cross = Math.abs((b.x - a.x) * (point.y - a.y) - (b.y - a.y) * (point.x - a.x)) / length
  return cross <= 2
}

function pointOnSegment(point: FloorPoint, a: FloorPoint, b: FloorPoint): boolean {
  if (!pointOnLine(point, a, b)) return false
  const length = Math.hypot(b.x - a.x, b.y - a.y)
  if (length < 1) return sameFloorPoint(point, a)
  const dot = (point.x - a.x) * (b.x - a.x) + (point.y - a.y) * (b.y - a.y)
  return dot >= -2 && dot <= length * length + 2
}

function trimChainsToNeighborEnds(chains: FloorPoint[][]): void {
  for (let i = 0; i < chains.length; i += 1) {
    const chain = chains[i]!
    const next = chains[(i + 1) % chains.length]!
    const end = chain[chain.length - 1]!
    const prev = chain[chain.length - 2] ?? chain[0]!
    const nextStart = next[0]!
    const nextSecond = next[1] ?? nextStart
    if (
      !sameFloorPoint(end, nextStart) &&
      Math.hypot(end.x - nextStart.x, end.y - nextStart.y) <= 800 &&
      pointOnSegment(nextStart, prev, end)
    ) {
      chain[chain.length - 1] = nextStart
    }
    const trimmedEnd = chain[chain.length - 1]!
    if (
      !sameFloorPoint(trimmedEnd, nextStart) &&
      Math.hypot(trimmedEnd.x - nextStart.x, trimmedEnd.y - nextStart.y) <= 800 &&
      pointOnLine(trimmedEnd, nextStart, nextSecond)
    ) {
      next[0] = trimmedEnd
    }
  }
}

function innerContourWithDoorCenters(
  footprint: FloorPoint[],
  walls: FloorWall[],
  doors: FloorDoor[],
): FloorPoint[] {
  if (walls.length === 0 || footprint.length < 3) return footprint
  const chains: FloorPoint[][] = []
  for (let i = 0; i < footprint.length; i += 1) {
    const a = footprint[i]!
    const b = footprint[(i + 1) % footprint.length]!
    const wall = matchFloorWall(a, b, walls)
    const edgeLen = Math.hypot(b.x - a.x, b.y - a.y)
    if (!wall && edgeLen <= 800) {
      const prevA = footprint[(i - 1 + footprint.length) % footprint.length]!
      const nextB = footprint[(i + 2) % footprint.length]!
      if (matchFloorWall(prevA, a, walls) && matchFloorWall(b, nextB, walls)) continue
    }
    const normal = wall ? wallInteriorNormal(wall, footprint) : edgeInteriorNormal(a, b, footprint)
    const inset = wall ? innerFaceDistance(wall) : 0
    const cuts = wall ? doorCutsOnEdge(a, b, wall, doors) : []
    const marks = [0, edgeLen]
    for (const cut of cuts) {
      marks.push(cut.t0, cut.t1)
    }
    marks.sort((left, right) => left - right)
    const chain: FloorPoint[] = []
    for (let m = 0; m < marks.length - 1; m += 1) {
      const t0 = marks[m]!
      const t1 = marks[m + 1]!
      if (t1 - t0 < 0.5) continue
      const midT = (t0 + t1) / 2
      const inDoor = cuts.some((cut) => midT >= cut.t0 - 0.5 && midT <= cut.t1 + 0.5)
      const distance = inDoor || !wall ? 0 : inset
      const base0 = wall ? projectToWallCenter(pointOnEdge(a, b, t0), wall) : pointOnEdge(a, b, t0)
      const base1 = wall ? projectToWallCenter(pointOnEdge(a, b, t1), wall) : pointOnEdge(a, b, t1)
      const p0 =
        (wall && obliqueFloorPoint(wall, base0, footprint, inDoor)) || offsetPoint(base0, normal, distance)
      const p1 =
        (wall && obliqueFloorPoint(wall, base1, footprint, inDoor)) || offsetPoint(base1, normal, distance)
      if (chain.length > 0 && !sameFloorPoint(chain[chain.length - 1]!, p0)) chain.push(p0)
      else if (chain.length === 0) chain.push(p0)
      if (!sameFloorPoint(chain[chain.length - 1]!, p1)) chain.push(p1)
    }
    if (chain.length >= 2 && chain.some((point) => !sameFloorPoint(point, chain[0]!))) chains.push(chain)
  }
  if (chains.length < 3) return footprint
  trimChainsToNeighborEnds(chains)

  const corners: Array<FloorPoint | null> = chains.map((chain, i) => {
    const next = chains[(i + 1) % chains.length]!
    const end = chain[chain.length - 1]!
    const prevPoint = chain[chain.length - 2] ?? chain[0]!
    const nextStart = next[0]!
    const nextSecond = next[1] ?? nextStart
    const hit = lineIntersection(prevPoint, end, nextStart, nextSecond)
    if (hit && Math.hypot(hit.x - end.x, hit.y - end.y) <= 800) return hit
    return null
  })
  const joined: FloorPoint[] = []
  for (let i = 0; i < chains.length; i += 1) {
    const chain = chains[i]!
    const startCorner = corners[(i - 1 + chains.length) % chains.length]
    const endCorner = corners[i]
    const startPoint = startCorner ?? chain[0]!
    if (joined.length === 0 || !sameFloorPoint(joined[joined.length - 1]!, startPoint)) {
      joined.push(startPoint)
    }
    if (!startCorner && !sameFloorPoint(startPoint, chain[0]!)) joined.push(chain[0]!)
    for (let k = 1; k < chain.length - 1; k += 1) {
      const point = chain[k]!
      if (!sameFloorPoint(joined[joined.length - 1]!, point)) joined.push(point)
    }
    const endPoint = endCorner ?? chain[chain.length - 1]!
    if (!sameFloorPoint(joined[joined.length - 1]!, endPoint)) joined.push(endPoint)
  }
  if (joined.length > 1 && sameFloorPoint(joined[0]!, joined[joined.length - 1]!)) joined.pop()
  const cleaned = cleanFootprint(joined)
  if (cleaned.length < 3 || footprintArea(cleaned) < 1000) return footprint
  if (Math.abs(signedFloorArea(cleaned)) < 1) return footprint
  return cleaned
}

function floorBoxSteps(projectPath: string, thickness: number, task?: TaskPlanContext): TaskPlanStep[] {
  const model = floorDesignModel(projectPath, task)
  const walls = readFloorWalls(model)
  const doors = readFloorDoors(model)
  const spaces =
    model?.spaces && typeof model.spaces === 'object'
      ? (model.spaces as Record<string, unknown>)
      : {}
  const steps: TaskPlanStep[] = [
    {
      kind: 'tool',
      title: '查找已有地面',
      description: '查找 Floors 图层上已有的地面，避免和新轮廓叠在一起。',
      tool: {
        toolName: 'mcp__sketchup-mcp-server__query_entities',
        argsJson: stringifyToolArgs({
          layer: 'Floors',
          recursive: true,
          include_components: true,
          limit: 2000,
        }),
      },
    },
    {
      kind: 'tool',
      title: '删除已有地面',
      description: '删除已有地面，再按墙内轮廓重画，门洞处按墙中心划分。',
      tool: {
        toolName: 'mcp__sketchup-mcp-server__delete_entity',
        argsJson: stringifyToolArgs({
          entity_ids: ['__RESOLVE__'],
        }),
      },
    },
  ]
  for (const [spaceId, raw] of Object.entries(spaces)) {
    if (!raw || typeof raw !== 'object') continue
    const space = raw as { name?: unknown; footprint?: unknown }
    const points = readFootprintPoints(space.footprint)
    if (!points) continue
    const cleaned = innerContourWithDoorCenters(cleanFootprint(points), walls, doors)
    if (cleaned.length < 3) continue
    const label = typeof space.name === 'string' && space.name.trim() ? space.name.trim() : spaceId
    steps.push(...floorContourSteps(label, cleaned, thickness))
  }
  return steps
}

export function buildWallContourFloorPlan(
  goal: string,
  task?: TaskPlanContext,
): TaskPlan {
  const projectPath = task ? resolveTaskToolWorkingDirectory(task) || '.' : '.'
  const thickness = wallContourFloorThicknessMm(goal)
  return {
    goal,
    summary: `按各空间墙内轮廓创建地面，门洞处按墙中心划分，厚度 ${thickness} mm，不重做墙体。`,
    steps: [
      ...floorBoxSteps(projectPath, thickness, task),
      {
        kind: 'tool',
        title: '场景验收',
        tool: {
          toolName: 'mcp__sketchup-mcp-server__get_scene_info',
          argsJson: stringifyToolArgs({}),
        },
      },
    ],
  }
}

export function buildCanonicalFloorplanParsePlan(
  goal: string,
  task?: TaskPlanContext,
): TaskPlan {
  const sourcePath = findFloorplanRelativePathForTask(task)
  const projectPath = task ? resolveTaskToolWorkingDirectory(task) : '.'
  const importId = task?.id
    ? `review_${task.id.replace(/[^a-zA-Z0-9]/g, '').slice(0, 12)}`
    : 'review_floorplan'
  const steps: TaskPlanStep[] = [floorplanParseStep(task)]
  if (sourcePath) {
    steps.push({
      kind: 'tool',
      title: '生成并校验 design_model.json',
      description:
        '读取刚生成的 source_interpretation.json，写入墙体、对齐后的家具/水电候选，执行墙体几何与拓扑 QA，并生成带家具的 design_model_preview.svg。此步骤只准备可审阅数据，不创建 SketchUp 实体。',
      tool: {
        toolName: 'mcp__sketchup-mcp-server__import_floorplan_to_model',
        argsJson: stringifyToolArgs({
          project_path: projectPath,
          source_path: sourcePath,
          import_id: importId,
          source_interpretation_path: SOURCE_INTERPRETATION_JSON,
          wall_height: 2500,
          wall_thickness: 120,
          overwrite: true,
        }),
      },
    })
    steps.push(floorplanConstraintStep(task))
    steps.push({
      kind: 'tool',
      title: '复核导入阶段与图纸一致性',
      description:
        '调用导入复核，对照识别报告、几何 QA、叠加图和预览，确认墙、门、窗、房间和标注是否齐全。此步骤不创建 SketchUp 实体。',
      tool: {
        toolName: 'mcp__sketchup-mcp-server__review_import_stages',
        argsJson: stringifyToolArgs({
          project_path: projectPath,
          import_id: importId,
        }),
      },
    })
  }
  return {
    goal,
    summary:
      '平面图识别 → 生成 design_model.json → 几何 QA 与导入复核（等待确认，不执行 SketchUp）',
    steps,
  }
}

function applyCanonicalFloorplanParse(plan: TaskPlan, task?: TaskPlanContext): TaskPlan {
  const goal = (plan.goal ?? '').trim()
  if (!looksLikeSketchUpFloorplanParseOnlyGoal(goal)) return plan
  const canonical = buildCanonicalFloorplanParsePlan(goal || plan.goal, task)
  const blocked = /execute_project_model|build_and_execute_rectangular_space|create_rectangular_room/i
  const covered = /floorplan|import_floorplan_to_model|validate_import_source_constraints|review_import_stages|^bash$/i
  const extras = plan.steps.filter((step) => {
    const name = step.tool?.toolName ?? ''
    if (!name || blocked.test(name) || covered.test(name)) return false
    return /record_import_correction|apply_design_model_correction|capture_design|review_model_against_import_source|fs_read/i.test(
      name,
    )
  })
  if (extras.length === 0) return canonical
  return {
    ...canonical,
    summary: `${canonical.summary}；保留反思补充的复核步骤`,
    steps: [...canonical.steps, ...extras],
  }
}

/**
 * Live SketchUp plan repair (one path). Does not call coerceSketchUp* rewriters.
 * Parse-only → canonical bash. Confirm → keep/insert execute. Else: gate execute
 * before confirm, patch args, execute before organize, drop fantasy CAD bash,
 * strip import tools on branch-only edits.
 */
function dropSatisfiedSourceInterpretation(plan: TaskPlan, task?: TaskPlanContext): TaskPlan {
  if (!readVectorInterpretationInfo(task)) return plan
  const steps = plan.steps.filter(
    (step) => !/generate_source_interpretation/i.test(step.tool?.toolName ?? ''),
  )
  if (steps.length === plan.steps.length) return plan
  return { ...plan, steps }
}

function confirmGoalText(plan: TaskPlan, task?: TaskPlanContext): string {
  return [plan.goal, task?.goal, task?.title].filter((text) => Boolean(text?.trim())).join('\n')
}

function ensureExecuteOnConfirmedFloorplan(plan: TaskPlan, task?: TaskPlanContext): TaskPlan {
  const goal = confirmGoalText(plan, task)
  if (!looksLikeExplicitModelConfirm(goal)) return plan
  if (
    plan.steps.some((step) => /execute_project_model/i.test(step.tool?.toolName ?? ''))
  ) {
    return plan
  }
  const ready = plan.steps.some((step) =>
    /import_source_pipeline|import_floorplan_to_model|organize_project_entities/i.test(
      step.tool?.toolName ?? '',
    ),
  )
  if (!ready) {
    const confirmed = buildConfirmedFloorplanExecutePlan(plan.goal || goal)
    return {
      ...confirmed,
      goal: plan.goal || confirmed.goal,
      summary: plan.summary || confirmed.summary,
    }
  }
  const executeStep: TaskPlanStep = {
    kind: 'tool',
    title: '围护落模到 SketchUp',
    description: '确认后的 execute_project_model。',
    tool: {
      toolName: 'mcp__sketchup-mcp-server__execute_project_model',
      argsJson: stringifyToolArgs({ project_path: '.', clean_before_execute: true }),
    },
  }
  const steps = plan.steps.flatMap((step) => {
    if (/build_and_execute_rectangular_space|create_rectangular_room/i.test(step.tool?.toolName ?? '')) {
      return [executeStep]
    }
    return [step]
  })
  if (steps.some((step) => /execute_project_model/i.test(step.tool?.toolName ?? ''))) {
    return { ...plan, steps }
  }
  const organizeIdx = steps.findIndex((step) =>
    /organize_project_entities/i.test(step.tool?.toolName ?? ''),
  )
  if (organizeIdx >= 0) steps.splice(organizeIdx, 0, executeStep)
  else steps.push(executeStep)
  return { ...plan, steps }
}

/**
 * Plain 「画房间」must stay on the rectangular room tool — never execute_project_model,
 * which would rebuild leftover CAD walls from a prior parse.
 */
function coerceRoomShellAwayFromFloorplanExecute(plan: TaskPlan): TaskPlan {
  const goal = (plan.goal ?? '').trim()
  if (!goal) return plan
  if (
    looksLikeSketchUpCadGoal(goal) ||
    looksLikeSketchUpFloorplanParseGoal(goal) ||
    looksLikeSketchUpContinueExecuteGoal(goal) ||
    looksLikeExplicitModelConfirm(goal)
  ) {
    return plan
  }
  const macro = tryMatchSketchUpBranchEditMacro(goal)
  if (!macro || macro.intent !== 'room_shell') return plan
  const toolNames = plan.steps.map((step) => step.tool?.toolName ?? '').filter(Boolean)
  const hasFloorplanExecute = toolNames.some((name) =>
    /execute_project_model|import_source_pipeline|import_floorplan_to_model/i.test(name),
  )
  const hasRoomTool = toolNames.some((name) =>
    /build_and_execute_rectangular_space|create_rectangular_room/i.test(name),
  )
  if (!hasFloorplanExecute && hasRoomTool) return plan
  return { ...plan, summary: macro.summary, steps: macro.steps }
}

function appendFloorsAfterExecute(plan: TaskPlan, task?: TaskPlanContext): TaskPlan {
  const hasExecute = plan.steps.some((step) =>
    /execute_project_model/i.test(step.tool?.toolName ?? ''),
  )
  if (!hasExecute) return plan
  if (plan.steps.some((step) => /create_line/i.test(step.tool?.toolName ?? ''))) return plan
  const projectPath = task ? resolveTaskToolWorkingDirectory(task) || '.' : '.'
  const thickness = wallContourFloorThicknessMm([plan.goal, task?.goal, task?.title].filter(Boolean).join('\n'))
  const floorSteps = floorBoxSteps(projectPath, thickness, task).filter(
    (step) => !/get_scene_info/i.test(step.tool?.toolName ?? ''),
  )
  if (!floorSteps.some((step) => /create_line/i.test(step.tool?.toolName ?? ''))) return plan
  const executeIdx = plan.steps.findIndex((step) =>
    /execute_project_model/i.test(step.tool?.toolName ?? ''),
  )
  const steps = [...plan.steps]
  steps.splice(executeIdx + 1, 0, ...floorSteps)
  return {
    ...plan,
    summary: plan.summary
      ? `${plan.summary}；墙体落模后按墙内轮廓创建地面`
      : '墙体落模后按墙内轮廓创建地面',
    steps,
  }
}

export function repairSketchUpCadPlan(plan: TaskPlan, task?: TaskPlanContext): TaskPlan {
  const furnitureGoal = [plan.goal, task?.goal, task?.title].filter(Boolean).join('\n')
  if (looksLikeParsedFurniturePlacementGoal(furnitureGoal)) {
    return buildParsedFurniturePlacementPlan(plan.goal || furnitureGoal, task)
  }
  if (looksLikeWallContourFloorGoal(furnitureGoal)) {
    return buildWallContourFloorPlan(plan.goal || furnitureGoal, task)
  }
  let next = applyCanonicalFloorplanParse(plan, task)
  next = coerceRoomShellAwayFromFloorplanExecute(next)
  next = dropSatisfiedSourceInterpretation(next, task)
  next = gateUnconfirmedFloorplanExecute(next)
  next = ensureExecuteOnConfirmedFloorplan(next, task)
  next = stripInventedOpeningsOnCadExecute(next)
  next = ensureExecuteBeforeOrganize(next)
  next = patchSketchUpPlanToolArgs(next, task)
  if (planUsesFantasyCadBash(next)) {
    next = {
      ...next,
      steps: next.steps.filter((step) => {
        if (step.tool?.toolName !== 'bash') return true
        const args = parseToolArgsJsonLenient(step.tool.argsJson || '{}')
        const command = typeof args.command === 'string' ? args.command : ''
        return !looksLikeFantasyCadBash(command)
      }),
    }
  }
  if (task && isBranchOnlyEditMetadata(task.metadata)) {
    next = stripBranchForbiddenImportTools(next)
  } else {
    next = ensureImportIdOnExtractSteps(next)
  }
  next = appendFloorsAfterExecute(next, task)
  return patchConfirmedModelReviewArgs(next, task)
}

function patchConfirmedModelReviewArgs(plan: TaskPlan, task?: TaskPlanContext): TaskPlan {
  const goal = confirmGoalText(plan, task)
  const confirming =
    looksLikeExplicitModelConfirm(goal) || looksLikeSketchUpContinueExecuteGoal(goal)
  if (!confirming) return plan
  const projectPath = task ? resolveTaskToolWorkingDirectory(task) || '.' : '.'
  const importId = existingFloorplanImportId(task)
  const steps = plan.steps.map((step) => {
    const name = step.tool?.toolName ?? ''
    if (!/review_model_against_import_source/i.test(name) || !step.tool) return step
    return {
      ...step,
      tool: {
        ...step.tool,
        argsJson: stringifyToolArgs({
          project_path: projectPath,
          import_id: importId,
        }),
      },
    }
  })
  const hasReview = steps.some((step) =>
    /review_model_against_import_source/i.test(step.tool?.toolName ?? ''),
  )
  const hasCapture = steps.some((step) => /capture_design/i.test(step.tool?.toolName ?? ''))
  const hasExecute = steps.some((step) => /execute_project_model/i.test(step.tool?.toolName ?? ''))
  if (!hasExecute) return { ...plan, steps }
  const sceneIdx = steps.findIndex((step) => /get_scene_info/i.test(step.tool?.toolName ?? ''))
  const insertAt = sceneIdx >= 0 ? sceneIdx : steps.length
  const added: TaskPlanStep[] = []
  if (!hasCapture) {
    added.push({
      kind: 'tool',
      title: '截取落模视图',
      description: '截取当前 SketchUp 视图，供对照图纸复核。',
      tool: {
        toolName: 'mcp__sketchup-mcp-server__capture_design',
        argsJson: stringifyToolArgs({
          output_path: join(projectPath, 'scripts/su_phases/model_capture.png'),
          width: 1920,
          height: 1080,
        }),
      },
    })
  }
  if (!hasReview) {
    added.push({
      kind: 'tool',
      title: '对照导入源复核模型',
      description: '把落模后的墙、洞口和空间对照导入源证据。',
      tool: {
        toolName: 'mcp__sketchup-mcp-server__review_model_against_import_source',
        argsJson: stringifyToolArgs({
          project_path: projectPath,
          import_id: importId,
        }),
      },
    })
  }
  if (added.length > 0) steps.splice(insertAt, 0, ...added)
  return { ...plan, steps }
}
