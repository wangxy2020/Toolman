import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { resolveSketchupBridgeDirectory } from '../../cad-mcp-paths'
import { readComposedDesignModel, writeSplitDesignModel } from '../design-model-files'
import { parseFinishesFromText, readFinishRecord } from './finishes'
import { applyUserSizeOverrides } from './size-overrides'
import { pruneFloorplanWorkspace, resolveInterpretation, resolveParseJson } from '../floorplan-artifacts'
import { findMcpToolName, type PipelineStepRunner } from './parse-pipeline'
import { RECIPE_TOOL_NAMES } from './recipe-tool-names'


const BRIDGE_CONTRACT_FILES = [
  'lib/su_bridge/version.rb',
  'lib/su_bridge/command_dispatcher.rb',
  'lib/su_bridge/version.rb',
  'lib/su_bridge/entities/wall_builder.rb',
  'lib/su_bridge/entities/face_builder.rb',
  'lib/su_bridge/entity_manager.rb',
]

function pluginRoots(): string[] {
  const roots = [join(homedir(), 'Library', 'Application Support')]
  const appData = process.env.APPDATA?.trim()
  if (appData) roots.push(appData)
  return roots.filter((root) => existsSync(root))
}

function installedPluginDirs(): string[] {
  const found: string[] = []
  for (const support of pluginRoots()) {
    const names = readdirSync(support, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && (entry.name.startsWith('SketchUp ') || entry.name === 'SketchUp'))
      .map((entry) => entry.name)
    for (const name of names) {
      const plugins = join(support, name, 'SketchUp', 'Plugins')
      const nested = join(support, name, 'Plugins')
      if (existsSync(join(plugins, 'su_bridge'))) found.push(plugins)
      else if (existsSync(join(nested, 'su_bridge'))) found.push(nested)
    }
  }
  return found
}

function installedPluginMismatch(): boolean {
  const source = resolveSketchupBridgeDirectory()
  if (!source) return false
  return installedPluginDirs().some((pluginsDir) =>
    BRIDGE_CONTRACT_FILES.some((rel) => {
      const left = join(source, rel)
      const right = join(pluginsDir, 'su_bridge', rel)
      return !existsSync(left) || !existsSync(right) || readFileSync(left, 'utf8') !== readFileSync(right, 'utf8')
    }),
  )
}

/** Modeling starts only when the installed SuBridge matches this program. */
function sketchupPluginBlockers(): string[] {
  if (process.env.VITEST === 'true') return []
  const source = resolveSketchupBridgeDirectory()
  if (!source) return ['未找到程序自带的 SketchUp 插件源文件']
  if (installedPluginDirs().length === 0) return ['SketchUp 插件尚未安装。先安装 SuBridge，并重启 SketchUp。']
  if (installedPluginMismatch()) {
    const expected = expectedBridgeVersion()
    return [`已安装的 SketchUp 插件与当前程序不一致（程序 ${expected || '未知'}）。先覆盖安装 SuBridge，并重启 SketchUp，再落模。`]
  }
  return []
}

function sketchupPluginWarnings(): string[] {
  return []
}

export function expectedBridgeVersion(): string {
  const source = resolveSketchupBridgeDirectory()
  if (!source) return ''
  const text = readFileSync(join(source, 'lib/su_bridge/version.rb'), 'utf8')
  return text.match(/VERSION\s*=\s*"([^"]+)"/)?.[1] ?? ''
}

/**
 * Why the model stage cannot run from data alone. An empty list means the parse
 * produced usable modeling data and the code pipeline may execute it.
 */
function modelPipelineBlockers(workingDirectory: string): string[] {
  const model = readComposedDesignModel(join(workingDirectory, 'design_model.json'))
  if (!model) return ['design_model.json 不存在或无法组合']
  const walls = model.walls && typeof model.walls === 'object' ? Object.keys(model.walls).length : 0
  if (walls === 0) return ['design_model 里没有墙体']
  const metadata = model.metadata && typeof model.metadata === 'object' ? (model.metadata as Record<string, unknown>) : {}
  const qa = metadata.geometry_qa && typeof metadata.geometry_qa === 'object'
    ? (metadata.geometry_qa as { passed?: unknown; status?: unknown })
    : null
  if (qa && (qa.passed === false || /fail/i.test(String(qa.status ?? '')))) {
    return ['design_model 几何 QA 未通过']
  }
  return []
}

function readJsonFile(path: string): Record<string, unknown> | null {
  if (!existsSync(path)) return null
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/** Modeling must use this task's drawing, not a leftover CAD model. */
function currentDrawingBlockers(workingDirectory: string): string[] {
  const parse = readJsonFile(join(workingDirectory, resolveParseJson(workingDirectory)))
  const interpretation = readJsonFile(join(workingDirectory, resolveInterpretation(workingDirectory)))
  const walls = Array.isArray(interpretation?.walls) ? interpretation.walls.length : 0
  const parseSource = typeof parse?.source_file === 'string' ? parse.source_file : ''
  const generatedPreview = /su_phases|floorplan_wall_overlay/i.test(parseSource)
  if (!generatedPreview && parse?.source_kind === 'raster' && (walls < 4 || interpretation?.modeling_allowed === false)) {
    return ['本次图片还没有生成墙体，不能用工作区里上一份 design_model 落模']
  }
  const interpretationSource =
    interpretation?.source && typeof interpretation.source === 'object'
      ? String(
          (interpretation.source as { path?: unknown; source_file?: unknown }).path ??
            (interpretation.source as { source_file?: unknown }).source_file ??
            '',
        )
      : ''
  if (
    parseSource &&
    interpretationSource &&
    !interpretationSource.includes(parseSource) &&
    !parseSource.includes(interpretationSource)
  ) {
    return [`本次识别来源是 ${interpretationSource}，与当前图纸 ${parseSource} 不一致`]
  }
  return []
}

function parseJsonLoose(text: string): Record<string, unknown> | null {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    const parsed = JSON.parse(text.slice(start, end + 1)) as unknown
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

function statusOf(text: string): string {
  const parsed = parseJsonLoose(text)
  const status = parsed?.status ?? parsed?.overall_status
  if (typeof status === 'string') return status.toLowerCase()
  return text.match(/"(?:overall_)?status"\s*:\s*"([^"]+)"/)?.[1]?.toLowerCase() ?? ''
}

/** Treat already_organized as success so the pipeline does not loop. */
function organizeStepOk(output: string): boolean {
  const status = statusOf(output)
  if (/^(failed|error|blocked)$/.test(status)) return false
  if (/^(success|passed|ok)$/.test(status)) return true
  if (status !== 'skipped') return false
  const parsed = parseJsonLoose(output)
  const reason = String(parsed?.reason ?? '').toLowerCase()
  if (reason === 'already_organized') return true
  const org =
    parsed?.organization && typeof parsed.organization === 'object'
      ? (parsed.organization as Record<string, unknown>)
      : null
  const leaf = Number(org?.leaf_count ?? parsed?.leaf_count ?? 0)
  return Number.isFinite(leaf) && leaf > 0
}


/** Scene was cleared or never executed — skipGeometry must not keep pretending walls exist. */
function organizeLooksSceneEmpty(output: string): boolean {
  return /No entities with entity_id|Run execute_project_model first|missing_entity_id/i.test(output)
}

/** Write may have finished in SketchUp; the socket reply never arrived. */
function organizeResponseLost(output: string): boolean {
  return /response was lost|execution outcome is unknown/i.test(output)
}

/** A verify that compared the scene, as opposed to one the bridge never answered. */
function verifyCompared(output: string): boolean {
  const parsed = parseJsonLoose(output)
  return Array.isArray(parsed?.missing) || Array.isArray(parsed?.bbox_mismatch) || Array.isArray(parsed?.duplicates)
}

function verifyMismatchSummary(output: string): string {
  const parsed = parseJsonLoose(output)
  const names = (key: string) =>
    Array.isArray(parsed?.[key])
      ? (parsed[key] as Array<{ name?: unknown }>).map((item) => String(item?.name ?? '')).filter(Boolean).slice(0, 6)
      : []
  return [
    names('missing').length ? `缺失 ${names('missing').join('、')}` : '',
    names('bbox_mismatch').length ? `位置偏差 ${names('bbox_mismatch').join('、')}` : '',
    names('duplicates').length ? `重叠 ${names('duplicates').join('、')}` : '',
  ]
    .filter(Boolean)
    .join('；') || '见 steps.verify'
}

function bridgeConnectionDown(output: string): boolean {
  return /Connection refused|Failed to connect|ECONNREFUSED/i.test(output)
}

function brief(text: string): Record<string, unknown> {
  const parsed = parseJsonLoose(text)
  if (!parsed) return { detail: text.slice(0, 400) }
  const keep = [
    'status',
    'reason',
    'message',
    'missing_count',
    'bbox_mismatch',
    'floors_created',
    'floors_expected',
    'ceilings_created',
    'placed_count',
    'already_placed_count',
    'skipped_count',
    'leaf_count',
    'warnings',
    'failed_steps',
    'quality',
  ]
  const briefed = Object.fromEntries(keep.filter((key) => parsed[key] !== undefined).map((key) => [key, parsed[key]]))
  const org =
    parsed.organization && typeof parsed.organization === 'object'
      ? (parsed.organization as Record<string, unknown>)
      : null
  if (org && briefed.leaf_count === undefined && org.leaf_count !== undefined) briefed.leaf_count = org.leaf_count
  if (org?.quality !== undefined && briefed.quality === undefined) briefed.quality = org.quality
  return briefed
}

/**
 * Modeling from confirmed design_model data, in fixed order:
 * execute → floors → ceilings → furniture → MEP → organize → finishes → verify → capture → presentation → walkthrough.
 * MEP and presentation/walkthrough run only when the model asks for them (include_mep / include_presentation).
 * requirementsText is the model's copy of the user's sizes and finishes for this build.
 * Verification runs after floors because it requires floor entities.
 * Stops at the first step that fails; the model then repairs from the returned step results.
 *
 * When skipGeometry is true (geometry already built this task), only organize /
 * verify / capture run — re-running execute+floors was stacking duplicate floors.
 */
export async function runFloorplanModelPipeline(options: {
  workingDirectory: string
  toolNames: readonly string[]
  runStep: PipelineStepRunner
  skipGeometry?: boolean
  includeMep?: boolean
  includePresentation?: boolean
  requirementsText?: string
}): Promise<string> {
  const { workingDirectory, toolNames, runStep, skipGeometry = false, requirementsText = '' } = options
  const wantsMep = options.includeMep === true
  const wantsPresentation = options.includePresentation === true
  const blockers = [...modelPipelineBlockers(workingDirectory), ...currentDrawingBlockers(workingDirectory), ...sketchupPluginBlockers()]
  const nextStepRebuild =
    '先用 toolman_correct_interpretation 或 bash 修 design_model / 删除错误场景实体，必要时重新导入；修好后再次调用 toolman_floorplan_model_pipeline。不要用零散 create_wall 往脏场景叠墙。'
  const nextStepVerifyOnly =
    '几何已落模。不要再次清场或重铺地面。直接再次调用 toolman_floorplan_model_pipeline（会跳过 execute/floors，只强制分组并核对）。'

  if (blockers.length > 0) {
    return JSON.stringify({
      status: 'needs_model',
      reason: `解析数据不能直接落模：${blockers.join('；')}。后续工作交给模型处理。`,
      blockers,
      next_step: nextStepRebuild,
    })
  }

  const warnings = sketchupPluginWarnings()
  let skipGeom = skipGeometry
  if (skipGeom) {
    warnings.push('已跳过清场/铺地（本任务几何已建过）；只重新分组并核对。')
  }
  const steps: Record<string, unknown> = {}
  const stop = (stage: string, detail: string) => {
    const sceneEmpty = organizeLooksSceneEmpty(detail)
    const receiptLost = organizeResponseLost(detail)
    const bridgeDown = !receiptLost && (bridgeConnectionDown(detail) || /bridge query failed/i.test(detail))
    const verifyStage = /verify_scene|organize_project|capture_design|get_scene|review_model/.test(stage)
    // Empty scene or dead bridge means prior "geometry ready" is stale — force a rebuild next.
    const geometryBuilt = skipGeom || steps.execute !== undefined || steps.floors !== undefined
    const geometryReady = sceneEmpty || bridgeDown ? false : geometryBuilt || verifyStage
    const next =
      sceneEmpty
        ? '场景为空或已清空。调用 toolman_floorplan_model_pipeline({"force_rebuild":true}) 重新落模（不要只改 design_model）。'
        : bridgeDown
          ? 'SketchUp 桥接未连接。确认 SketchUp 已开、SuBridge 已加载且版本一致后，再调用 toolman_floorplan_model_pipeline({"force_rebuild":true})。'
          : receiptLost && geometryReady
            ? '分组或核对的回执丢失，桥接未必断开。几何多半已落模。不要 force_rebuild。确认 SketchUp 仍开着后，再次调用 toolman_floorplan_model_pipeline 重新分组并核对。'
            : geometryReady
              ? nextStepVerifyOnly
              : nextStepRebuild
    return JSON.stringify({
      status: 'needs_model',
      failed_stage: stage,
      reason: detail.slice(0, 600),
      warnings,
      steps,
      geometry_ready: geometryReady,
      next_step: next,
    })
  }

  const mcp = (short: string) => findMcpToolName(toolNames, short)
  const bridgeTool = mcp('get_bridge_info')
  if (bridgeTool) {
    const bridge = await runStep(bridgeTool, {})
    steps.bridge = brief(bridge.output)
    const reported = parseJsonLoose(bridge.output)
    const version = String(
      reported?.version ?? (reported?.bridge_info && typeof reported.bridge_info === 'object'
        ? (reported.bridge_info as { version?: unknown }).version
        : '') ?? '',
    )
    const expected = expectedBridgeVersion()
    if (bridge.failed) {
      return stop('get_bridge_info', bridge.output)
    }
    if (version && expected && version !== expected) {
      return stop(
        'get_bridge_info',
        `SketchUp 正在运行的插件版本是 ${version}，当前程序是 ${expected}。先覆盖安装 SuBridge，并重启 SketchUp，再落模。`,
      )
    }
  }
  const sized = readComposedDesignModel(join(workingDirectory, 'design_model.json'))
  if (sized && requirementsText.trim()) {
    const conflicts = applyUserSizeOverrides(sized, requirementsText)
    if (conflicts.length > 0) {
      writeSplitDesignModel(join(workingDirectory, 'design_model.json'), sized)
      warnings.push(`用户尺寸与图纸不一致，已按用户当次尺寸修改：${conflicts.map((item) => `${item.target} ${item.drawing_mm}→${item.user_mm}`).join('，')}`)
    }
  }

  const executeTool = mcp('execute_project_model')
  const verifyTool = mcp('verify_scene_against_design_model')
  const organizeTool = mcp('organize_project_entities')
  const sceneTool = mcp('get_scene_info')
  const reviewTool = mcp('review_model_against_import_source')
  if (!executeTool || !verifyTool || !organizeTool) {
    return JSON.stringify({ status: 'needs_model', reason: 'SketchUp MCP 缺少落模、核对或分组工具', warnings, steps })
  }

  const runGeometry = async (): Promise<string | null> => {
    const executed = await runStep(executeTool, {
      project_path: workingDirectory,
      clean_before_execute: true,
    })
    steps.execute = brief(executed.output)
    if (executed.failed || /^(failed|error|blocked|not_executed)/.test(statusOf(executed.output))) {
      return stop('execute_project_model', executed.output)
    }

    const floors = await runStep(RECIPE_TOOL_NAMES.floors, {})
    steps.floors = brief(floors.output)
    const floorsParsed = parseJsonLoose(floors.output)
    const floorsCreated = Number(floorsParsed?.floors_created ?? 0)
    const floorsExpected = Number(floorsParsed?.floors_expected ?? 0)
    const floorsFullCreate =
      Number.isFinite(floorsCreated) &&
      Number.isFinite(floorsExpected) &&
      floorsExpected > 0 &&
      floorsCreated >= floorsExpected
    const floorsOk =
      ['passed', 'needs_confirmation'].includes(statusOf(floors.output)) ||
      (statusOf(floors.output) === 'partial' && floorsFullCreate)
    if (floors.failed || !floorsOk) {
      return stop('toolman_wall_contour_floors', floors.output)
    }

    const model = readComposedDesignModel(join(workingDirectory, 'design_model.json'))
    const ceilingSpaces = model?.spaces
    const zones = model?.ceiling_zones
    const hasSpaces = Boolean(ceilingSpaces && typeof ceilingSpaces === 'object' && Object.keys(ceilingSpaces).length > 0)
    const hasZones = Boolean(zones && typeof zones === 'object' && Object.keys(zones).length > 0)
    if (hasSpaces || hasZones) {
      const ceilings = await runStep(RECIPE_TOOL_NAMES.ceilings, {})
      steps.ceilings = brief(ceilings.output)
      if (ceilings.failed || !['passed', 'needs_confirmation', 'no_zones'].includes(statusOf(ceilings.output))) {
        return stop('toolman_ceiling_zones', ceilings.output)
      }
    }

    const mepModel = readComposedDesignModel(join(workingDirectory, 'design_model.json'))
    const spaces = mepModel?.spaces
    if (wantsMep && spaces && typeof spaces === 'object' && Object.keys(spaces).length > 0) {
      const placed = await runStep(RECIPE_TOOL_NAMES.mep, {})
      steps.mep = brief(placed.output)
      if (placed.failed || !['passed', 'no_spaces'].includes(statusOf(placed.output))) {
        return stop('toolman_place_mep', placed.output)
      }
    }

    const furnitureTool = mcp('place_parsed_furniture')
    const components = model?.components
    const hasFurniture =
      Boolean(components) && typeof components === 'object' && Object.keys(components as Record<string, unknown>).length > 0
    if (furnitureTool && hasFurniture) {
      const placed = await runStep(furnitureTool, { project_path: workingDirectory })
      steps.furniture = brief(placed.output)
      if (placed.failed || /^(failed|error|blocked)/.test(statusOf(placed.output))) {
        return stop('place_parsed_furniture', placed.output)
      }
    }
    return null
  }

  if (!skipGeom) {
    const geometryError = await runGeometry()
    if (geometryError) return geometryError
  }

  // Always force re-group after a rebuild. Stale metadata.organization from an
  // earlier import made organize skip, so new floors stayed ungrouped.
  const runOrganize = async () => {
    let organized = await runStep(organizeTool, { project_path: workingDirectory, force: true })
    if ((organized.failed || !organizeStepOk(organized.output)) && organizeResponseLost(organized.output)) {
      if (bridgeTool) {
        const bridge = await runStep(bridgeTool, {})
        steps.bridge_recheck = brief(bridge.output)
        if (bridge.failed || bridgeConnectionDown(bridge.output) || organizeResponseLost(bridge.output)) {
          return { organized: bridge, stage: 'get_bridge_info' }
        }
      }
      warnings.push('分组回执丢失，桥接仍可用，已重新分组。')
      organized = await runStep(organizeTool, { project_path: workingDirectory, force: true })
    }
    return { organized, stage: 'organize_project_entities' }
  }

  let recovered = await runOrganize()
  let organized = recovered.organized
  steps.organize = brief(organized.output)
  if (
    skipGeom &&
    recovered.stage === 'organize_project_entities' &&
    (organized.failed || !organizeStepOk(organized.output)) &&
    organizeLooksSceneEmpty(organized.output)
  ) {
    warnings.push('场景为空，忽略本任务已建几何标记，改为重新 execute/floors。')
    skipGeom = false
    delete steps.organize
    const geometryError = await runGeometry()
    if (geometryError) return geometryError
    recovered = await runOrganize()
    organized = recovered.organized
    steps.organize = brief(organized.output)
  }
  if (organized.failed || !organizeStepOk(organized.output) || recovered.stage !== 'organize_project_entities') {
    return stop(recovered.stage, organized.output)
  }

  const mepAfter = readComposedDesignModel(join(workingDirectory, 'design_model.json'))
  const mepSpaces = mepAfter?.spaces
  const mepDevices = mepAfter?.mep && typeof mepAfter.mep === 'object' ? (mepAfter.mep as { devices?: unknown }).devices : null
  if (
    mepSpaces &&
    typeof mepSpaces === 'object' &&
    Object.keys(mepSpaces).length > 0 &&
    wantsMep &&
    (!mepDevices || typeof mepDevices !== 'object' || Object.keys(mepDevices).length === 0)
  ) {
    const placed = await runStep(RECIPE_TOOL_NAMES.mep, {})
    steps.mep = brief(placed.output)
    if (placed.failed || !['passed', 'no_spaces'].includes(statusOf(placed.output))) {
      return stop('toolman_place_mep', placed.output)
    }
  }

  const finishModel = readComposedDesignModel(join(workingDirectory, 'design_model.json'))
  if (finishModel && !readFinishRecord(finishModel.finishes)) {
    const parsedFinishes = parseFinishesFromText(requirementsText)
    if (parsedFinishes) {
      finishModel.finishes = parsedFinishes
      writeSplitDesignModel(join(workingDirectory, 'design_model.json'), finishModel)
    }
  }
  const finishesReady = readFinishRecord(readComposedDesignModel(join(workingDirectory, 'design_model.json'))?.finishes)
  if (finishesReady) {
    const painted = await runStep(RECIPE_TOOL_NAMES.finishes, {})
    steps.finishes = brief(painted.output)
    if (painted.failed || statusOf(painted.output) !== 'passed') {
      return stop('toolman_apply_finishes', painted.output)
    }
  }

  if (sceneTool) {
    const scene = await runStep(sceneTool, {})
    steps.scene = brief(scene.output)
    if (scene.failed) return stop('get_scene_info', scene.output)
  }
  if (reviewTool) {
    const reviewed = await runStep(reviewTool, { project_path: workingDirectory })
    steps.import_review = brief(reviewed.output)
    if (reviewed.failed || /^(failed|error)/.test(statusOf(reviewed.output))) {
      return stop('review_model_against_import_source', reviewed.output)
    }
  }

  const verified = await runStep(verifyTool, { project_path: workingDirectory })
  steps.verify = brief(verified.output)
  const verifyPassed = !verified.failed && statusOf(verified.output) === 'passed'
  if (!verifyPassed && !verifyCompared(verified.output)) {
    return stop('verify_scene_against_design_model', verified.output)
  }
  if (!verifyPassed) {
    warnings.push(
      `场景核对有出入（${verifyMismatchSummary(verified.output)}）。几何已落模；按需修复，不需要就结束，不要为此重跑本流程。`,
    )
  }

  const presentationSpaces = readComposedDesignModel(join(workingDirectory, 'design_model.json'))?.spaces
  if (wantsPresentation && presentationSpaces && typeof presentationSpaces === 'object' && Object.keys(presentationSpaces).length > 0) {
    const presented = await runStep(RECIPE_TOOL_NAMES.presentation, {})
    steps.presentation = brief(presented.output)
    if (presented.failed || statusOf(presented.output) !== 'passed') {
      return stop('toolman_capture_presentation', presented.output)
    }
    const walked = await runStep(RECIPE_TOOL_NAMES.walkthrough, {})
    steps.walkthrough = brief(walked.output)
    if (walked.failed || statusOf(walked.output) !== 'passed') {
      return stop('toolman_export_walkthrough', walked.output)
    }
  }
  pruneFloorplanWorkspace(workingDirectory)

  return JSON.stringify({
    status: 'passed',
    warnings,
    steps,
    geometry_ready: true,
  })
}
