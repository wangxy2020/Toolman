import { execFile, execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'

import type { ToolDefinition } from '@toolman/model-gateway'
import { isTaskToolStepRecord, parseTaskToolStepInput, type AgentTask, type TaskPlanStep } from '@toolman/shared'

import type { HeadlessToolOutcome } from '../../agent-generation/headless-tool-loop'
import { executeToolCall } from '../../tool-executor.service'
import type { ToolExecutionContext } from '../../tool-executor/types'
import { readComposedDesignModel, writeSplitDesignModel } from '../design-model-files'
import { CORRECTIONS_PATH, VISION_GEOMETRY_PATH } from '../floorplan-artifacts'
import { injectStepContextIntoToolArgs } from '../executor/step-context'
import {
  floorplanParseBashCommand,
  planCeilingZones,
  planWallContourFloors,
  requestedFloorplanSourceForTask,
  resolveFloorplanParseSource,
} from '../planner/plan-repair-sketchup'
import type { SurfaceIssue } from '../planner/surface-contours'
import { resolveTaskToolWorkingDirectory } from '../task-workspace.service'
import { evaluateCompletionGate } from './completion-gate'
import { RECIPE_TOOL_NAMES } from './recipe-tool-names'
import { readSkillById } from './stage-skills'
import { compileBriefModel } from './brief-model'
import {
  classifyFinishEntity,
  finishSurfaces,
  materialMatches,
  parseFinishesFromText,
  readFinishRecord,
  type FinishSurface,
} from './finishes'
import { buildMepLayout, pipeBox } from './mep-layout'
import {
  describePlanScope,
  isWholeDrawingPlan,
  type PlanCandidate,
  planCandidatesForModel,
  type PlanScope,
  readPlanCandidates,
  resolvePlanScope,
} from './plan-selection'
import { planRoomCameras, requiredPresentationRooms } from './presentation'
import { planWalkthrough, WALKTHROUGH_FPS, WALKTHROUGH_PATH } from './walkthrough'

export { RECIPE_TOOL_NAMES } from './recipe-tool-names'

const execFileAsync = promisify(execFile)

const PLAN_PARAM_DESCRIPTION =
  '图纸里有多张平面时，指定按哪张建模：填 plans 里的 id（如 plan_3）或位置（如 右下）。plans 会标出每张平面的墙段数、是否与墙体所取平面布局相同（same_layout_as_selected）和整张解析从中取了什么（used_for）。布局相同的平面仍按整张图纸解析，墙线用最干净的一份，家具取自指定平面；布局不同时只解析指定平面。之后省略 plan 会沿用上次的指定，填「全部」恢复自动'
const PLAN_ONLY_PARAM_DESCRIPTION = '与 plan 一起用：true 时只用指定平面自己的线条解析，裁掉其他平面。默认 false'

export const SKETCHUP_RECIPE_TOOL_DEFS: ToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: RECIPE_TOOL_NAMES.parsePipeline,
      description:
        '解析图纸并导入为 design_model：DWG/DXF 做矢量量测，图片只做盘点和 OCR（在写入墙体之前停在 needs_vision）。有墙体后依次 import、review、validate，返回结果和 next_step。review / validate 的差异是参考，由你判断要不要修；下一步（落模、修正识别、或交给用户确认）由你按用户要求决定。',
      parameters: {
        type: 'object',
        properties: {
          source: { type: 'string', description: '要解析的图纸文件名或相对路径；省略时按任务消息中的文件名选择' },
          plan: { type: 'string', description: PLAN_PARAM_DESCRIPTION },
          plan_only: { type: 'boolean', description: PLAN_ONLY_PARAM_DESCRIPTION },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: RECIPE_TOOL_NAMES.modelPipeline,
      description:
        '按 design_model 依次落模：先清场建墙和门窗，再地面、天花，有家具时放家具，然后分组、核对、截图。调用本工具即表示确认按当前 design_model 落模。失败返回 needs_model 时按 failed_stage 和 next_step 处理后再调用；不要用零散 create_wall 叠墙。',
      parameters: {
        type: 'object',
        properties: {
          include_mep: { type: 'boolean', description: '同时放置开关、插座、灯位和水电点。默认 false' },
          include_presentation: { type: 'boolean', description: '同时生成室内机位截图和游览视频。默认 false' },
          user_requirements: {
            type: 'string',
            description: '用户对这次落模提出的尺寸和材质要求（原话或整理后的中文，如“层高 2800，白墙，原木地板”）。没有就省略',
          },
          force_rebuild: { type: 'boolean', description: '本任务已落模后仍要清场重建时设为 true' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: RECIPE_TOOL_NAMES.parse,
      description:
        '运行 Toolman 矢量量测脚本，读取工作区图纸（DWG/DXF/图片/PDF）。工作区只留下墙体叠加图等 QA 图；量测结果写入内部目录。脚本只负责量测；结果需要再用复核工具和看图核对。',
      parameters: {
        type: 'object',
        properties: {
          source: { type: 'string', description: '要解析的图纸文件名或相对路径；省略时按任务消息中的文件名选择' },
          plan: { type: 'string', description: PLAN_PARAM_DESCRIPTION },
          plan_only: { type: 'boolean', description: PLAN_ONLY_PARAM_DESCRIPTION },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: RECIPE_TOOL_NAMES.floors,
      description:
        '在墙和门窗落模之后，沿墙内轮廓创建地面（门洞和落地洞口处延伸到墙中心线，与相邻房间地面在此分界），用 create_line + push_pull 向下 50mm，不重建墙体。墙体没有围合的空间退回空间轮廓并在 issues 中列出。本任务导入的墙还没写入场景时返回 needs_walls。',
      parameters: {
        type: 'object',
        properties: {
          thickness_mm: { type: 'number', description: '地面厚度，默认 50' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: RECIPE_TOOL_NAMES.ceilings,
      description:
        '在墙落模之后，按各房间创建天花：沿墙内表面，门洞处也停在墙内表面（与地面不同），厚 8 mm，顶面在墙顶。返回 passed / needs_confirmation / no_zones / needs_walls / failed 和 issues。',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: RECIPE_TOOL_NAMES.walkthrough,
      description:
        '按房间连通顺序生成相机路径，逐帧截图，再用 ffmpeg 合成 scripts/su_phases/walkthrough.mp4。返回时长、帧数和路径。',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: RECIPE_TOOL_NAMES.presentation,
      description:
        '按房间设置室内机位并截图。有图像模型时再准备渲染简报；没有时交付机位截图，并标明未渲染。不要把视口截图说成效果图。',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: RECIPE_TOOL_NAMES.mep,
      description:
        '按房间放置开关、插座、灯位和水电点，并生成沿墙或顶的管段。没有水电图时使用推定位置，并列入待确认。放置后按名称核对数量。',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: RECIPE_TOOL_NAMES.finishes,
      description:
        '按 design_model.finishes 给墙、地、顶和家具上材质。没有记录时，按 user_requirements 里的材质描述（如白墙、原木地板）写入。上完后回查实体材质，不一致则失败。',
      parameters: {
        type: 'object',
        properties: {
          user_requirements: { type: 'string', description: '用户的材质要求，例如“白墙，原木地板，浅灰吊顶”' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: RECIPE_TOOL_NAMES.writeBrief,
      description:
        '没有图纸时，按用户给出的房间名称、开间、进深和净高写入 design_model.json。尺寸不全时返回 needs_input 和缺项，不要猜尺寸。写入成功后再调用 toolman_floorplan_model_pipeline。',
      parameters: {
        type: 'object',
        properties: {
          brief: { type: 'string', description: '用户原话。可省略，省略时使用当前任务目标' },
          ceiling_height_mm: { type: 'number', description: '净高，毫米' },
          wall_thickness_mm: { type: 'number', description: '墙厚，毫米。用户没说时可省略' },
          rooms: {
            type: 'array',
            description: '房间列表。每项含 name、width_mm、depth_mm',
            items: { type: 'object' },
          },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: RECIPE_TOOL_NAMES.writeGeometry,
      description:
        '看图后一次写入整套建模几何：外墙、隔墙、房间、门窗、家具、层高。坐标用毫米 [x, y]。相邻墙端点要相接。写入后程序会重新解析并导入。局部修补再用 toolman_correct_interpretation。',
      parameters: {
        type: 'object',
        properties: {
          story_height: { type: 'number', description: '层高，毫米。图上没标时按常见住宅层高补全' },
          walls: {
            type: 'array',
            description: '全部墙段。每段含 path、thickness、height。外墙和隔墙都要写，端点相接。',
            items: { type: 'object' },
          },
          rooms: {
            type: 'array',
            description: '房间。每间含 name、polygon、label_point。',
            items: { type: 'object' },
          },
          openings: {
            type: 'array',
            description: '门窗。每项含 type、center 或 path、width、height、sill_height。',
            items: { type: 'object' },
          },
          furniture: {
            type: 'array',
            description: '家具。每项含 name、center、width_mm、depth_mm、height_mm、room、rotation_deg。图上没有家具时传空数组并说明。',
            items: { type: 'object' },
          },
          assumptions: { type: 'string', description: '补全墙厚、层高、门窗尺寸时的依据' },
        },
        required: ['walls', 'rooms', 'openings'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: RECIPE_TOOL_NAMES.correct,
      description:
        '记录对图纸识别的结构化修正。之后每次重新解析都会按位置自动重放。记录后再调用一次 toolman_floorplan_parse_pipeline。坐标单位 mm，与识别结果一致。',
      parameters: {
        type: 'object',
        properties: {
          corrections: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                op: {
                  type: 'string',
                  enum: [
                    'add_wall',
                    'set_wall',
                    'remove_wall',
                    'add_opening',
                    'set_opening',
                    'remove_opening',
                    'add_room',
                    'add_furniture',
                    'set_story',
                    'add_ceiling_zone',
                    'set_ceiling_zone',
                    'remove_ceiling_zone',
                    'accept_issue',
                  ],
                },
                match: {
                  type: 'object',
                  description:
                    '定位已有对象：墙用 near=[[x1,y1],[x2,y2]] 两端点；门窗/吊顶用 near=[x,y]；accept_issue 用 code + near 或 wall_id / text',
                },
                values: {
                  type: 'object',
                  description:
                    '新值：坐标写成 [x, y] 或 [x, y, z]。墙 path/thickness/height，外墙和隔墙端点要相接；房间 name/polygon/label_point/ceiling_mm；门窗 type/center/path/width/height/sill_height；家具 name/center/width_mm/depth_mm/height_mm/room；层高 height；吊顶 bottom_mm/polygon/label_point/room/kind',
                },
                note: { type: 'string', description: '修正理由' },
              },
              required: ['op'],
            },
          },
          remove_ids: { type: 'array', items: { type: 'string' }, description: '撤销之前记录的修正 id' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: RECIPE_TOOL_NAMES.readModel,
      description:
        '读取组合后的 design_model。默认 summary 只返回数量、geometry_qa 和 import_id。section=walls 返回墙索引（id、名称、路径、厚度、高度）；带 wall_id 时只返回这一面墙。修复时先看核对结果，不要反复读取整份文件。',
      parameters: {
        type: 'object',
        properties: {
          section: {
            type: 'string',
            enum: ['summary', 'walls', 'openings', 'spaces', 'components', 'metadata'],
            description: '默认 summary。walls / openings / spaces 返回精简索引。',
          },
          wall_id: { type: 'string', description: '只在 section=walls 时使用，返回这一面墙' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: RECIPE_TOOL_NAMES.viewImage,
      description:
        '把图片交给模型亲眼查看：图纸叠加图、原始图纸图片、design_model 预览截图、落模截图。解析图片/扫描图和核对落模结果时必须使用。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '相对工作目录的图片路径（png/jpg/webp/svg，svg 会先转成图片）' },
          purpose: { type: 'string', description: '看图目的，例如“核对门的位置”' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: RECIPE_TOOL_NAMES.readSkill,
      description: '读取技能目录里某个技能的全文（做法、步骤、注意事项）。',
      parameters: {
        type: 'object',
        properties: { name: { type: 'string', description: '技能名，见系统提示里的技能目录' } },
        required: ['name'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: RECIPE_TOOL_NAMES.finish,
      description:
        '结束本轮任务。程序会列出本任务已开始但没做完的项（open_items）；有未完成项又没写 open_items_reason 时返回 blocked。',
      parameters: {
        type: 'object',
        properties: {
          summary: { type: 'string', description: '给用户的中文结果说明' },
          open_items_reason: {
            type: 'string',
            description: '还有未完成项、但你判断不需要做时，写明原因（会告诉用户）',
          },
          awaiting_confirmation: {
            type: 'boolean',
            description: '需要用户先确认（例如确认识别结果再落模）时设为 true',
          },
        },
        required: ['summary'],
      },
    },
  },
]

function root(task: AgentTask): string {
  return resolveTaskToolWorkingDirectory(task)
}

function countCollection(value: unknown): number {
  return value && typeof value === 'object' ? Object.keys(value as object).length : 0
}

async function runVectorParse(task: AgentTask, args: Record<string, unknown>): Promise<HeadlessToolOutcome> {
  const requested = resolveFloorplanParseSource(
    task,
    typeof args.source === 'string' && args.source.trim() ? args.source.trim() : requestedFloorplanSourceForTask(task),
  )
  const cwd = root(task)
  const plan = typeof args.plan === 'string' ? args.plan.trim() : ''
  const planOnly = args.plan_only === true
  const run = async (scope: PlanScope) => {
    const { stdout, stderr } = await execFileAsync('/bin/bash', ['-lc', floorplanParseBashCommand(undefined, undefined, requested, scope)], {
      cwd,
      maxBuffer: 16 * 1024 * 1024,
      timeout: 10 * 60_000,
    })
    return [stdout, stderr].filter(Boolean).join('\n').trim()
  }
  try {
    let scope: PlanScope = {}
    let candidate: PlanCandidate | null = null
    let reused = false
    let wholeSheet: PlanCandidate[] = []
    const previous = readPlanCandidates(cwd, requested)
    if (plan && !isWholeDrawingPlan(plan)) {
      let known = previous
      // A restricted run only lists its own plan; the whole drawing is needed to pick another.
      if (!known || known.restricted || known.candidates.length === 0) {
        await run({})
        known = readPlanCandidates(cwd, requested)
      }
      wholeSheet = known?.candidates ?? []
      const resolved = resolvePlanScope(wholeSheet, plan, planOnly)
      if (!resolved) {
        return {
          result: JSON.stringify({
            status: 'unknown_plan',
            plan,
            plans: planCandidatesForModel(wholeSheet),
            message: '没有找到这张平面。按 plans 里的 id 或位置重新指定；图纸只有一张平面时不填 plan。',
          }),
        }
      }
      scope = resolved.scope
      candidate = resolved.candidate
    } else if (!plan && previous && (previous.scope.region || previous.scope.focus)) {
      scope = previous.scope
      reused = true
      wholeSheet = previous.restricted ? [] : previous.candidates
      const region = scope.region ?? scope.focus
      candidate = wholeSheet.find((item) => item.region === region) ?? null
    }
    const text = await run(scope)
    const listed = readPlanCandidates(cwd, requested)
    if (!scope.region && listed) wholeSheet = listed.candidates
    if (scope.focus) candidate = wholeSheet.find((item) => item.region === scope.focus) ?? candidate
    const plans = wholeSheet.length > 1 ? planCandidatesForModel(wholeSheet) : null
    const scopeNote = describePlanScope(scope, candidate, wholeSheet, reused)
    const tail = [
      scopeNote,
      plans && !scope.region && !scope.focus ? `图纸里有 ${plans.length} 张平面：${JSON.stringify(plans)}` : '',
      plans && (scope.region || scope.focus) ? `平面列表：${JSON.stringify(plans)}` : '',
    ]
      .filter(Boolean)
      .map((line) => `\n${line}`)
      .join('')
    return { result: `${text || '脚本执行完成，无输出'}${tail}` }
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string; message?: string }
    return {
      result: JSON.stringify({
        status: 'error',
        message: err.message ?? '矢量解析脚本失败',
        stdout: (err.stdout ?? '').slice(-4000),
        stderr: (err.stderr ?? '').slice(-4000),
      }),
    }
  }
}

interface StepResult {
  title: string
  tool: string
  ok: boolean
  skipped?: boolean
  output: string
}

function looksFailed(output: string): boolean {
  const text = output.trim()
  return /^(Error|.*failed)/i.test(text) || /"(?:status)"\s*:\s*"(?:error|failed)"|"success"\s*:\s*false/.test(text.slice(0, 400))
}

/**
 * Runs create_line → push_pull pairs one shape at a time. A failed shape is
 * recorded and skipped so the remaining shapes still get built; the caller
 * reports which ones failed.
 */
function mcpPrefix(steps: TaskPlanStep[]): string | null {
  const name = steps.find((step) => step.tool?.toolName.includes('__'))?.tool?.toolName
  if (!name) return null
  return name.split('__').slice(0, -1).join('__')
}

function batchResults(output: string): Array<Record<string, unknown>> | null {
  const start = output.indexOf('{')
  const end = output.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    const parsed = JSON.parse(output.slice(start, end + 1)) as { status?: unknown; results?: unknown }
    // A failed batch can still have committed the successful creates. The rows
    // are required so a later redraw does not stack a second set of floors.
    if (!Array.isArray(parsed.results)) return null
    return parsed.results.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
  } catch {
    return null
  }
}

function batchUnavailable(output: string): boolean {
  return /unknown method|未知工具|unsupported|not supported/i.test(output)
}

function batchEntityIds(row: Record<string, unknown> | undefined): string[] {
  if (!row) return []
  const direct = row.entity_ids
  if (Array.isArray(direct) && direct.length > 0) return direct.map((id) => String(id)).filter(Boolean)
  const nested = row.result
  if (nested && typeof nested === 'object') {
    const ids = (nested as { entity_ids?: unknown }).entity_ids
    if (Array.isArray(ids)) return ids.map((id) => String(id)).filter(Boolean)
  }
  return []
}

function batchRowOk(row: Record<string, unknown>): boolean {
  if (typeof row.ok === 'boolean') return row.ok
  return String(row.status ?? 'success').toLowerCase() === 'success'
}

const SHAPE_CLEANUP_TOOLS = new Set(['query_entities', 'delete_entity'])

async function runShapeStepsBatch(steps: TaskPlanStep[], context: ToolExecutionContext): Promise<StepResult[] | null> {
  const prefix = mcpPrefix(steps)
  if (!prefix) return null
  // Never batch query/delete — cleanup must run first or floors/ceilings stack duplicates.
  const operations = steps
    .filter((step) => step.tool?.toolName)
    .map((step, index) => ({
      operation_id: `shape_${index}`,
      operation_type: (step.tool?.toolName.split('__').pop() ?? '').trim(),
      payload: JSON.parse(step.tool?.argsJson || '{}') as Record<string, unknown>,
    }))
    .filter(
      (item) =>
        item.operation_type &&
        !SHAPE_CLEANUP_TOOLS.has(item.operation_type) &&
        item.operation_type !== 'delete_entity',
    )
  if (operations.length === 0) return null
  const createOps = operations.filter((item) => item.operation_type !== 'push_pull')
  const pushOps = operations.filter((item) => item.operation_type === 'push_pull')
  let createsCommitted = false
  try {
    const created = await executeToolCall(
      `${prefix}__execute_bridge_operation_batch`,
      JSON.stringify({ operations_json: JSON.stringify(createOps), stop_on_error: false }),
      context,
    )
    const createdResults = batchResults(created)
    // No per-operation rows means the batch never reported created entities, so
    // the sequential path can still draw. Rows mean geometry may already exist.
    if (!createdResults) {
      if (!looksFailed(created) || batchUnavailable(created)) return null
      return [{ title: '批量绘制轮廓', tool: 'create_line', ok: false, output: created.slice(0, 400) }]
    }
    if (createdResults.length !== createOps.length) {
      return [{ title: '批量绘制轮廓', tool: 'create_line', ok: false, output: created.slice(0, 400) }]
    }
    createsCommitted = createdResults.some((row) => batchRowOk(row) && batchEntityIds(row).length > 0)
    const resolvedPush = pushOps.map((item, index) => {
      const entityIds = batchEntityIds(createdResults[index])
      return {
        ...item,
        payload: {
          ...item.payload,
          entity_ids: entityIds.length > 0 ? entityIds : item.payload.entity_ids,
        },
      }
    })
    const pushed = resolvedPush.length
      ? await executeToolCall(
          `${prefix}__execute_bridge_operation_batch`,
          JSON.stringify({ operations_json: JSON.stringify(resolvedPush), stop_on_error: false }),
          context,
        )
      : '{"status":"success","results":[]}'
    const pushedResults = batchResults(pushed)
    const results: StepResult[] = []
    createOps.forEach((item, index) => {
      const row = createdResults[index] ?? {}
      results.push({
        title: item.operation_id,
        tool: item.operation_type,
        ok: batchRowOk(row) && batchEntityIds(row).length > 0,
        output: JSON.stringify(row).slice(0, 400),
      })
    })
    if (!pushedResults || pushedResults.length !== resolvedPush.length) {
      resolvedPush.forEach((item) => {
        results.push({ title: item.operation_id, tool: item.operation_type, ok: false, output: pushed.slice(0, 400) })
      })
      return results
    }
    resolvedPush.forEach((item, index) => {
      const row = pushedResults[index] ?? {}
      results.push({
        title: item.operation_id,
        tool: item.operation_type,
        ok: batchRowOk(row),
        output: JSON.stringify(row).slice(0, 400),
      })
    })
    return results
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (createsCommitted || (!batchUnavailable(message) && looksFailed(message))) {
      return [{ title: '批量绘制轮廓', tool: 'create_line', ok: false, output: message.slice(0, 400) }]
    }
    return null
  }
}

function isBenignDeleteFailure(output: string): boolean {
  return /reference to deleted Entity|entity (?:not found|already deleted)|no entities to delete/i.test(
    output,
  )
}

async function runShapeStepsSequential(
  steps: TaskPlanStep[],
  context: ToolExecutionContext,
  seedPrevious?: string,
): Promise<StepResult[]> {
  const results: StepResult[] = []
  let previous: string | undefined = seedPrevious
  let previousOk = true
  for (const step of steps) {
    const toolName = step.tool?.toolName ?? ''
    if (!toolName) continue
    const tool = toolName.split('__').pop() ?? toolName
    if (tool === 'push_pull' && !previousOk) {
      results.push({ title: step.title, tool, ok: false, skipped: true, output: '轮廓未创建，跳过拉伸' })
      continue
    }
    const argsJson = injectStepContextIntoToolArgs(toolName, step.tool?.argsJson ?? '{}', previous)
    if (tool === 'delete_entity' && /"entity_ids":\[\]|__RESOLVE__/.test(argsJson)) {
      // Only treat as empty when the previous query actually succeeded with no ids.
      // A failed query leaves __RESOLVE__ too — skipping delete then stacks duplicates.
      if (previousOk && previous && !looksFailed(previous)) {
        results.push({ title: step.title, tool, ok: true, skipped: true, output: '没有旧实体' })
        previous = undefined
        previousOk = true
        continue
      }
      results.push({
        title: step.title,
        tool,
        ok: false,
        output: '查询旧实体失败，未清理图层，跳过新建以免叠层',
      })
      previous = undefined
      previousOk = false
      continue
    }
    try {
      const output = await executeToolCall(toolName, argsJson, context)
      const ok = !looksFailed(output) || (tool === 'delete_entity' && isBenignDeleteFailure(output))
      results.push({ title: step.title, tool, ok, output: output.slice(0, 400) })
      previous = output
      previousOk = ok
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const ok = tool === 'delete_entity' && isBenignDeleteFailure(message)
      results.push({ title: step.title, tool, ok, output: message })
      previous = ok ? message : undefined
      previousOk = ok
    }
  }
  return results
}

async function runShapeCleanup(steps: TaskPlanStep[], context: ToolExecutionContext): Promise<StepResult[]> {
  if (steps.length === 0) return []
  const query = steps.find((step) => (step.tool?.toolName.split('__').pop() ?? '') === 'query_entities')
  const del = steps.find((step) => (step.tool?.toolName.split('__').pop() ?? '') === 'delete_entity')
  if (!query || !del) return runShapeStepsSequential(steps, context)

  const queryTool = query.tool!.toolName
  const deleteTool = del.tool!.toolName
  let queryOutput = ''
  let queryOk = false
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      queryOutput = await executeToolCall(queryTool, query.tool?.argsJson ?? '{}', context)
      queryOk = !looksFailed(queryOutput)
      if (queryOk) break
    } catch (error) {
      queryOutput = error instanceof Error ? error.message : String(error)
      queryOk = false
    }
  }
  const results: StepResult[] = [
    { title: query.title, tool: 'query_entities', ok: queryOk, output: queryOutput.slice(0, 400) },
  ]
  if (!queryOk) {
    results.push({
      title: del.title,
      tool: 'delete_entity',
      ok: false,
      output: '查询旧实体失败，未清理图层，跳过新建以免叠层',
    })
    return results
  }

  const argsJson = injectStepContextIntoToolArgs(deleteTool, del.tool?.argsJson ?? '{}', queryOutput)
  if (/"entity_ids":\[\]|__RESOLVE__/.test(argsJson)) {
    results.push({ title: del.title, tool: 'delete_entity', ok: true, skipped: true, output: '没有旧实体' })
    return results
  }
  try {
    const output = await executeToolCall(deleteTool, argsJson, context)
    const ok = !looksFailed(output) || isBenignDeleteFailure(output)
    results.push({ title: del.title, tool: 'delete_entity', ok, output: output.slice(0, 400) })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const ok = isBenignDeleteFailure(message)
    results.push({ title: del.title, tool: 'delete_entity', ok, output: message })
  }
  return results
}

async function runShapeSteps(steps: TaskPlanStep[], context: ToolExecutionContext): Promise<StepResult[]> {
  // Always clear existing floors/ceilings first; the old batch path skipped delete and stacked duplicates.
  const cleanup: TaskPlanStep[] = []
  const geometry: TaskPlanStep[] = []
  let inCleanup = true
  for (const step of steps) {
    const tool = (step.tool?.toolName.split('__').pop() ?? '').trim()
    if (inCleanup && SHAPE_CLEANUP_TOOLS.has(tool)) cleanup.push(step)
    else {
      inCleanup = false
      geometry.push(step)
    }
  }
  const cleanupResults = await runShapeCleanup(cleanup, context)
  const cleanupBlocked = cleanupResults.some(
    (item) => item.tool === 'delete_entity' && !item.ok && !item.skipped,
  )
  // Prefer no new floors over stacking another set on a polluted layer.
  if (cleanupBlocked) return cleanupResults
  const lastCleanup = [...cleanupResults].reverse().find((item) => !item.skipped)?.output
  const batched = geometry.length > 0 ? await runShapeStepsBatch(geometry, context) : []
  if (batched) return [...cleanupResults, ...batched]
  const sequential = await runShapeStepsSequential(geometry, context, lastCleanup)
  return [...cleanupResults, ...sequential]
}

function shapeStatus(results: StepResult[], created: number, expected: number, warnings: number): string {
  if (expected === 0 || created === 0) return 'failed'
  // Cleanup query/delete failures must not mark a full create as partial — that caused
  // agents to re-run floors and stack more duplicates.
  const geometryFailed = results.some(
    (item) => !item.ok && !item.skipped && !SHAPE_CLEANUP_TOOLS.has(item.tool),
  )
  if (created < expected || geometryFailed) return 'partial'
  return warnings > 0 ? 'needs_confirmation' : 'passed'
}

function failedSteps(results: StepResult[]): Array<{ title: string; output: string }> {
  return results.filter((item) => !item.ok).map(({ title, output }) => ({ title, output }))
}

function issueMessages(issues: SurfaceIssue[], severity: SurfaceIssue['severity']): string[] {
  return issues.filter((issue) => issue.severity === severity).map((issue) => issue.message)
}

function namedGroupQueryArgs(namePrefix: string): string {
  return JSON.stringify({
    entity_type: 'group',
    name_contains: namePrefix,
    recursive: true,
    include_components: true,
    limit: 2000,
  })
}

function entityIdsFromQuery(output: string): string[] {
  try {
    const parsed = JSON.parse(output) as { entity_ids?: unknown; entities?: unknown }
    if (Array.isArray(parsed.entity_ids)) {
      return parsed.entity_ids.map((id) => String(id)).filter(Boolean)
    }
    if (Array.isArray(parsed.entities)) {
      return parsed.entities
        .map((item) => {
          if (!item || typeof item !== 'object') return ''
          const row = item as { entity_id?: unknown; id?: unknown }
          return String(row.entity_id ?? row.id ?? '')
        })
        .filter(Boolean)
    }
  } catch {
    // fall through
  }
  return []
}

async function wipeLayerGroups(
  layer: string,
  context: ToolExecutionContext,
  prefix: string | null,
): Promise<StepResult | null> {
  if (!prefix) return null
  const namePrefix = layer === 'Floors' ? '地面_' : layer === 'Ceilings' ? '吊顶_' : ''
  try {
    // Layer wipe (not toolman-only): floors/ceilings after organize may sit nested
    // or lose attrs; query+delete of faces also left empty 地面_* husks behind.
    const output = await executeToolCall(
      `${prefix}__cleanup_model`,
      JSON.stringify({ layer_names: [layer] }),
      context,
    )
    if (looksFailed(output)) {
      return { title: `清理 ${layer} 图层`, tool: 'cleanup_model', ok: false, output: output.slice(0, 400) }
    }
    // Belt-and-suspenders: remove same-named husks that lost the Floors layer.
    // A failed residual query must abort — otherwise we recreate on leftovers.
    if (namePrefix) {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const queried = await executeToolCall(
          `${prefix}__query_entities`,
          namedGroupQueryArgs(namePrefix),
          context,
        )
        if (looksFailed(queried)) {
          return {
            title: `清理 ${layer} 图层`,
            tool: 'cleanup_model',
            ok: false,
            output: `清理后无法确认是否还有 ${namePrefix}*：${queried.slice(0, 300)}`,
          }
        }
        const leftover = entityIdsFromQuery(queried)
        if (leftover.length === 0) {
          return {
            title: `清理 ${layer} 图层`,
            tool: 'cleanup_model',
            ok: true,
            output: output.slice(0, 400),
          }
        }
        const argsJson = injectStepContextIntoToolArgs(
          `${prefix}__delete_entity`,
          JSON.stringify({ entity_ids: ['__RESOLVE__'] }),
          queried,
        )
        if (/"entity_ids":\[\]|__RESOLVE__/.test(argsJson)) {
          return {
            title: `清理 ${layer} 图层`,
            tool: 'cleanup_model',
            ok: false,
            output: `仍有 ${leftover.length} 个 ${namePrefix}* 但无法解析 entity_id，未新建以免叠层`,
          }
        }
        const deleted = await executeToolCall(`${prefix}__delete_entity`, argsJson, context)
        if (looksFailed(deleted) && !isBenignDeleteFailure(deleted)) {
          return {
            title: `清理 ${layer} 图层`,
            tool: 'cleanup_model',
            ok: false,
            output: deleted.slice(0, 400),
          }
        }
      }
      const verify = await executeToolCall(
        `${prefix}__query_entities`,
        namedGroupQueryArgs(namePrefix),
        context,
      )
      if (looksFailed(verify)) {
        return {
          title: `清理 ${layer} 图层`,
          tool: 'cleanup_model',
          ok: false,
          output: `清理后复查失败：${verify.slice(0, 300)}`,
        }
      }
      const residual = entityIdsFromQuery(verify)
      if (residual.length > 0) {
        return {
          title: `清理 ${layer} 图层`,
          tool: 'cleanup_model',
          ok: false,
          output: `清理后仍残留 ${residual.length} 个 ${namePrefix}*，未新建以免叠层`,
        }
      }
    }
    return {
      title: `清理 ${layer} 图层`,
      tool: 'cleanup_model',
      ok: true,
      output: output.slice(0, 400),
    }
  } catch (error) {
    return {
      title: `清理 ${layer} 图层`,
      tool: 'cleanup_model',
      ok: false,
      output: error instanceof Error ? error.message : String(error),
    }
  }
}

function entityHeightMm(entity: Record<string, unknown>): number | null {
  const box = entity.bounding_box
  if (!box || typeof box !== 'object') return null
  const min = (box as { min?: unknown }).min
  const max = (box as { max?: unknown }).max
  if (!Array.isArray(min) || !Array.isArray(max) || min.length < 3 || max.length < 3) return null
  const height = Math.abs(Number(max[2]) - Number(min[2]))
  return Number.isFinite(height) ? height : null
}

/** Remove zero-thickness outlines left beside an extruded slab of the same name. */
async function dropFlatDuplicateHusks(
  namePrefix: string,
  context: ToolExecutionContext,
  prefix: string | null,
): Promise<StepResult | null> {
  if (!prefix) return null
  try {
    const queried = await executeToolCall(`${prefix}__query_entities`, namedGroupQueryArgs(namePrefix), context)
    if (looksFailed(queried)) return null
    const parsed = JSON.parse(queried) as { entities?: unknown }
    if (!Array.isArray(parsed.entities)) return null
    const byName = new Map<string, Array<{ id: string; height: number }>>()
    for (const item of parsed.entities) {
      if (!item || typeof item !== 'object') continue
      const row = item as Record<string, unknown>
      const name = String(row.name ?? '')
      const id = String(row.entityID ?? row.entity_id ?? row.id ?? '')
      const height = entityHeightMm(row)
      if (!name.startsWith(namePrefix) || !id || height == null) continue
      const list = byName.get(name) ?? []
      list.push({ id, height })
      byName.set(name, list)
    }
    const huskIds: string[] = []
    for (const group of byName.values()) {
      const solid = group.some((item) => item.height > 1)
      if (!solid) continue
      for (const item of group) {
        if (item.height <= 1) huskIds.push(item.id)
      }
    }
    if (huskIds.length === 0) return null
    // Nested Outliner groups can invalidate sibling references when erased
    // together, so remove each leftover outline on its own.
    const outputs: string[] = []
    let ok = true
    for (const id of huskIds) {
      const deleted = await executeToolCall(
        `${prefix}__delete_entity`,
        JSON.stringify({ entity_ids: [id] }),
        context,
      )
      outputs.push(deleted.slice(0, 120))
      if (looksFailed(deleted) && !isBenignDeleteFailure(deleted)) ok = false
    }
    return { title: `删除未拉伸的 ${namePrefix}轮廓`, tool: 'delete_entity', ok, output: outputs.join(' | ').slice(0, 400) }
  } catch (error) {
    return {
      title: `删除未拉伸的 ${namePrefix}轮廓`,
      tool: 'delete_entity',
      ok: false,
      output: error instanceof Error ? error.message : String(error),
    }
  }
}

/**
 * Floors and ceilings follow the wall faces in the scene. When this task imported
 * a drawing and has not written those walls yet, building surfaces first leaves
 * slabs with no walls around them.
 */
export function wallsMissingFromScene(task: Pick<AgentTask, 'history'>): string | null {
  let importAt = -1
  let executeAt = -1
  task.history.forEach((step, index) => {
    if (!isTaskToolStepRecord(step) || step.status !== 'completed') return
    const name = parseTaskToolStepInput(step.input).toolName
    const short = (name.includes('__') ? (name.split('__').pop() ?? name) : name).toLowerCase()
    if (short === 'import_floorplan_to_model' || name === RECIPE_TOOL_NAMES.parsePipeline) importAt = index
    if (short !== 'execute_project_model') return
    const text = step.output?.text ?? ''
    if (/"status"\s*:\s*"success"/.test(text) && !/"raw_count"\s*:\s*0\b/.test(text) && !/"created"\s*:\s*0\b/.test(text)) {
      executeAt = index
    }
  })
  if (importAt < 0 || executeAt > importAt) return null
  return '本任务导入的墙和门窗还没有写入 SketchUp。地面和天花沿墙面生成，先调用 toolman_floorplan_model_pipeline（或 execute_project_model）建墙和门窗。'
}

async function runFloors(task: AgentTask, args: Record<string, unknown>, context: ToolExecutionContext): Promise<HeadlessToolOutcome> {
  const wallsMissing = wallsMissingFromScene(task)
  if (wallsMissing) {
    return { result: JSON.stringify({ status: 'needs_walls', floors_created: 0, reason: wallsMissing }) }
  }
  const thickness = typeof args.thickness_mm === 'number' && args.thickness_mm > 0 ? args.thickness_mm : 50
  const plan = planWallContourFloors(root(task) || '.', thickness, task)
  const expected = plan.wallEnclosedCount + plan.fallbackCount
  const wipe = await wipeLayerGroups('Floors', context, mcpPrefix(plan.steps))
  if (wipe && !wipe.ok) {
    return {
      result: JSON.stringify({
        status: 'failed',
        floors_created: 0,
        floors_expected: expected,
        reason: '清理 Floors 图层失败，未新建地面以免叠层',
        failed_steps: [{ title: wipe.title, output: wipe.output }],
      }),
    }
  }
  const results = await runShapeSteps(plan.steps, context)
  if (wipe) results.unshift(wipe)
  const husks = await dropFlatDuplicateHusks('地面_', context, mcpPrefix(plan.steps))
  if (husks) results.push(husks)
  const created = results.filter((item) => item.tool === 'push_pull' && item.ok).length
  const warnings = issueMessages(plan.issues, 'warning')
  return {
    result: JSON.stringify({
      status: shapeStatus(results, created, expected, warnings.length + plan.fallbackCount),
      floors_created: created,
      floors_expected: expected,
      wall_enclosed: plan.wallEnclosedCount,
      fallback_space_outline: plan.fallbackCount,
      warnings,
      auto_handled: issueMessages(plan.issues, 'info'),
      ...(plan.contourError ? { contour_error: plan.contourError } : {}),
      failed_steps: failedSteps(results),
    }),
  }
}

const FINISH_MCP = 'mcp__sketchup-mcp-server'

function queryEntities(output: string): Array<Record<string, unknown>> {
  const parsed = parseJsonObject(output)
  const rows = parsed?.entities
  return Array.isArray(rows) ? rows.filter((row): row is Record<string, unknown> => Boolean(row && typeof row === 'object')) : []
}

function parseJsonObject(text: string): Record<string, unknown> | null {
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

async function runWalkthrough(task: AgentTask, context: ToolExecutionContext): Promise<HeadlessToolOutcome> {
  const projectRoot = root(task)
  const modelPath = join(projectRoot, 'design_model.json')
  const model = readComposedDesignModel(modelPath)
  if (!model) return { result: JSON.stringify({ status: 'failed', reason: '没有可读的 design_model' }) }
  const plan = planWalkthrough(model)
  if (plan.frames.length === 0) return { result: JSON.stringify({ status: 'failed', reason: '没有可游览的房间' }) }

  const frameDir = join(projectRoot, '.toolman', 'su', 'walkthrough_frames')
  mkdirSync(frameDir, { recursive: true })
  for (const [index, frame] of plan.frames.entries()) {
    const aimed = await executeToolCall(
      `${FINISH_MCP}__set_camera_view`,
      JSON.stringify({
        eye_x: frame.eye[0],
        eye_y: frame.eye[1],
        eye_z: frame.eye[2],
        target_x: frame.target[0],
        target_y: frame.target[1],
        target_z: frame.target[2],
      }),
      context,
    )
    if (looksFailed(aimed)) {
      return { result: JSON.stringify({ status: 'failed', reason: `第 ${index + 1} 帧机位没有设上` }) }
    }
    const framePath = join(frameDir, `frame_${String(index + 1).padStart(3, '0')}.png`)
    const captured = await executeToolCall(
      `${FINISH_MCP}__capture_design`,
      JSON.stringify({ output_path: framePath, width: 1280, height: 720 }),
      context,
    )
    if (looksFailed(captured) || !existsSync(framePath)) {
      return { result: JSON.stringify({ status: 'failed', reason: `第 ${index + 1} 帧截图不存在` }) }
    }
  }

  const outputPath = join(projectRoot, WALKTHROUGH_PATH)
  mkdirSync(dirname(outputPath), { recursive: true })
  const ffmpegBin = ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg'].find((path) => existsSync(path)) ?? 'ffmpeg'
  try {
    await execFileAsync(
      ffmpegBin,
      [
        '-y',
        '-framerate',
        String(WALKTHROUGH_FPS),
        '-i',
        join(frameDir, 'frame_%03d.png'),
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        outputPath,
      ],
      { timeout: 120_000 },
    )
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { result: JSON.stringify({ status: 'failed', reason: `ffmpeg 没有合成视频：${message.slice(0, 180)}` }) }
  }
  if (!existsSync(outputPath)) {
    return { result: JSON.stringify({ status: 'failed', reason: '游览视频文件不存在' }) }
  }
  const durationSec = Number((plan.frames.length / WALKTHROUGH_FPS).toFixed(2))
  const presentation =
    model.presentation && typeof model.presentation === 'object' ? { ...(model.presentation as Record<string, unknown>) } : {}
  presentation.walkthrough = {
    path: WALKTHROUGH_PATH,
    rooms: plan.rooms,
    frames: plan.frames.length,
    fps: WALKTHROUGH_FPS,
    duration_sec: durationSec,
  }
  model.presentation = presentation
  writeSplitDesignModel(modelPath, model)
  return {
    result: JSON.stringify({
      status: 'passed',
      path: WALKTHROUGH_PATH,
      rooms: plan.rooms,
      frames: plan.frames.length,
      duration_sec: durationSec,
    }),
  }
}

async function runPresentation(
  task: AgentTask,
  context: ToolExecutionContext,
  visionSupported: boolean,
): Promise<HeadlessToolOutcome> {
  const projectRoot = root(task)
  const modelPath = join(projectRoot, 'design_model.json')
  const model = readComposedDesignModel(modelPath)
  if (!model) return { result: JSON.stringify({ status: 'failed', reason: '没有可读的 design_model' }) }
  const cameras = requiredPresentationRooms(planRoomCameras(model))
  if (cameras.length === 0) return { result: JSON.stringify({ status: 'failed', reason: '没有可设置机位的房间' }) }

  const shots: Array<{ room: string; path: string; rendered: boolean }> = []
  for (const camera of cameras) {
    const aimed = await executeToolCall(
      `${FINISH_MCP}__set_camera_view`,
      JSON.stringify({
        eye_x: camera.eye[0],
        eye_y: camera.eye[1],
        eye_z: camera.eye[2],
        target_x: camera.target[0],
        target_y: camera.target[1],
        target_z: camera.target[2],
      }),
      context,
    )
    if (looksFailed(aimed)) {
      return { result: JSON.stringify({ status: 'failed', reason: `${camera.room} 机位没有设上`, shots }) }
    }
    const outputPath = join(projectRoot, camera.shot)
    mkdirSync(dirname(outputPath), { recursive: true })
    const captured = await executeToolCall(
      `${FINISH_MCP}__capture_design`,
      JSON.stringify({ output_path: outputPath }),
      context,
    )
    if (looksFailed(captured) || !existsSync(outputPath)) {
      return { result: JSON.stringify({ status: 'failed', reason: `${camera.room} 机位截图不存在`, shots }) }
    }
    shots.push({ room: camera.room, path: camera.shot, rendered: false })
  }

  let brief: unknown = null
  if (visionSupported) {
    const prepared = await executeToolCall(
      `${FINISH_MCP}__prepare_render_brief`,
      JSON.stringify({
        project_path: projectRoot,
        render_goal: '室内效果图',
        source_snapshot_file: shots[0]?.path,
      }),
      context,
    )
    brief = parseJsonObject(prepared) ?? prepared.slice(0, 400)
  }

  model.presentation = {
    cameras,
    shots,
    rendered: false,
    note: visionSupported
      ? '机位截图已保存。渲染简报已准备，效果图尚未生成，不能把截图当作效果图。'
      : '当前没有图像模型，交付的是机位截图，不是效果图。',
    render_brief: brief,
  }
  writeSplitDesignModel(modelPath, model)
  return {
    result: JSON.stringify({
      status: 'passed',
      rendered: false,
      shots,
      note: (model.presentation as { note: string }).note,
    }),
  }
}

async function runMep(task: AgentTask, context: ToolExecutionContext): Promise<HeadlessToolOutcome> {
  const modelPath = join(root(task), 'design_model.json')
  const model = readComposedDesignModel(modelPath)
  if (!model) return { result: JSON.stringify({ status: 'failed', reason: '没有可读的 design_model' }) }
  const layout = buildMepLayout(model)
  if (!layout) return { result: JSON.stringify({ status: 'no_spaces', devices: 0, pipes: 0 }) }

  const queried = await executeToolCall(
    `${FINISH_MCP}__query_entities`,
    JSON.stringify({ recursive: true, include_components: true, limit: 5000 }),
    context,
  )
  if (looksFailed(queried)) {
    return { result: JSON.stringify({ status: 'failed', reason: '读取场景失败，水电未放置' }) }
  }
  const existing = new Set(queryEntities(queried).map((entity) => String(entity.name ?? '')))
  const created: string[] = []
  for (const item of Object.values(layout.devices)) {
    if (existing.has(item.name)) continue
    const [width, depth, height] = item.size
    const placed = await executeToolCall(
      `${FINISH_MCP}__create_box`,
      JSON.stringify({
        corner_x: item.position[0] - width / 2,
        corner_y: item.position[1] - depth / 2,
        corner_z: item.position[2],
        width,
        depth,
        height,
        name: item.name,
        layer: 'MEP',
      }),
      context,
    )
    if (looksFailed(placed)) {
      return { result: JSON.stringify({ status: 'failed', reason: `${item.name} 没有放置`, created }) }
    }
    created.push(item.name)
  }
  for (const item of Object.values(layout.pipes)) {
    if (existing.has(item.name)) continue
    const box = pipeBox(item)
    const placed = await executeToolCall(
      `${FINISH_MCP}__create_box`,
      JSON.stringify({
        corner_x: box.corner[0],
        corner_y: box.corner[1],
        corner_z: box.corner[2],
        width: box.width,
        depth: box.depth,
        height: box.height,
        name: item.name,
        layer: 'MEP',
      }),
      context,
    )
    if (looksFailed(placed)) {
      return { result: JSON.stringify({ status: 'failed', reason: `${item.name} 没有放置`, created }) }
    }
    created.push(item.name)
  }

  const checked = await executeToolCall(
    `${FINISH_MCP}__query_entities`,
    JSON.stringify({ recursive: true, include_components: true, limit: 5000 }),
    context,
  )
  const names = new Set(queryEntities(checked).map((entity) => String(entity.name ?? '')))
  const missing = [...Object.values(layout.devices), ...Object.values(layout.pipes)]
    .map((item) => item.name)
    .filter((name) => !names.has(name))
  const mep = model.mep && typeof model.mep === 'object' ? { ...(model.mep as Record<string, unknown>) } : {}
  mep.devices = layout.devices
  mep.pipes = layout.pipes
  mep.pending_confirmation = layout.pending_confirmation
  model.mep = mep
  writeSplitDesignModel(modelPath, model)
  if (missing.length > 0) {
    return { result: JSON.stringify({ status: 'failed', reason: '场景中的开关插座或管线数量与 design_model.mep 不一致', missing, created }) }
  }
  return {
    result: JSON.stringify({
      status: 'passed',
      device_count: Object.keys(layout.devices).length,
      pipe_count: Object.keys(layout.pipes).length,
      pending_confirmation: layout.pending_confirmation,
      created,
    }),
  }
}

async function runFinishes(
  task: AgentTask,
  args: Record<string, unknown>,
  context: ToolExecutionContext,
): Promise<HeadlessToolOutcome> {
  const modelPath = join(root(task), 'design_model.json')
  const model = readComposedDesignModel(modelPath)
  if (!model) return { result: JSON.stringify({ status: 'failed', reason: '没有可读的 design_model' }) }
  let finishes = readFinishRecord(model.finishes)
  if (!finishes) {
    finishes = parseFinishesFromText(typeof args.user_requirements === 'string' ? args.user_requirements : '')
    if (finishes) {
      model.finishes = finishes
      writeSplitDesignModel(modelPath, model)
    }
  }
  const surfaces = finishSurfaces(finishes)
  if (!finishes || surfaces.length === 0) {
    return { result: JSON.stringify({ status: 'no_finishes', applied: [] }) }
  }

  const queried = await executeToolCall(
    `${FINISH_MCP}__query_entities`,
    JSON.stringify({ recursive: true, include_components: true, limit: 5000 }),
    context,
  )
  if (looksFailed(queried)) {
    return { result: JSON.stringify({ status: 'failed', reason: '读取场景失败，材质未上', detail: queried.slice(0, 240) }) }
  }
  const entities = queryEntities(queried)
  const applied: Array<{ surface: FinishSurface; material_id: string; entity_ids: string[] }> = []
  for (const surface of surfaces) {
    const finish = finishes[surface]
    if (!finish) continue
    const ids = entities
      .filter((entity) => classifyFinishEntity(entity) === surface)
      .map((entity) => String(entity.entityID ?? entity.entity_id ?? ''))
      .filter(Boolean)
    if (ids.length === 0) {
      return { result: JSON.stringify({ status: 'failed', reason: `场景里没有可上材质的${surface}`, applied }) }
    }
    const painted = await executeToolCall(
      `${FINISH_MCP}__apply_material`,
      JSON.stringify({ entity_ids: ids, material_id: finish.material_id, color: finish.color }),
      context,
    )
    if (looksFailed(painted)) {
      return { result: JSON.stringify({ status: 'failed', reason: `${surface} 材质没有写上`, detail: painted.slice(0, 240), applied }) }
    }
    applied.push({ surface, material_id: finish.material_id, entity_ids: ids })
  }

  const checked = await executeToolCall(
    `${FINISH_MCP}__query_entities`,
    JSON.stringify({ recursive: true, include_components: true, limit: 5000 }),
    context,
  )
  const after = queryEntities(checked)
  const mismatches = surfaces.flatMap((surface) => {
    const finish = finishes?.[surface]
    if (!finish) return []
    return after
      .filter((entity) => classifyFinishEntity(entity) === surface)
      .filter((entity) => !materialMatches(entity, finish))
      .map((entity) => String(entity.name || entity.entityID || surface))
  })
  finishes.applied = {
    status: mismatches.length === 0 ? 'passed' : 'failed',
    surfaces: applied.map((item) => item.surface),
    mismatches: mismatches.slice(0, 8),
  }
  model.finishes = finishes
  writeSplitDesignModel(modelPath, model)
  if (mismatches.length > 0) {
    return {
      result: JSON.stringify({
        status: 'failed',
        reason: '回查材质与 design_model.finishes 不一致',
        mismatches: mismatches.slice(0, 8),
        applied,
      }),
    }
  }
  return { result: JSON.stringify({ status: 'passed', applied, finishes }) }
}

async function runCeilings(task: AgentTask, context: ToolExecutionContext): Promise<HeadlessToolOutcome> {
  const model = readComposedDesignModel(join(root(task), 'design_model.json'))
  const spaces = model?.spaces
  const zones = model?.ceiling_zones
  const hasSpaces = Boolean(spaces && typeof spaces === 'object' && Object.keys(spaces).length > 0)
  const hasZones = Boolean(zones && typeof zones === 'object' && Object.keys(zones).length > 0)
  if (!hasSpaces && !hasZones) {
    return { result: JSON.stringify({ status: 'no_zones', ceilings_created: 0 }) }
  }
  const wallsMissing = wallsMissingFromScene(task)
  if (wallsMissing) {
    return { result: JSON.stringify({ status: 'needs_walls', ceilings_created: 0, reason: wallsMissing }) }
  }
  const plan = planCeilingZones(root(task) || '.', task)
  const wipe = await wipeLayerGroups('Ceilings', context, mcpPrefix(plan.steps))
  if (wipe && !wipe.ok) {
    return {
      result: JSON.stringify({
        status: 'failed',
        ceilings_created: 0,
        reason: '清理 Ceilings 图层失败，未新建吊顶以免叠层',
        failed_steps: [{ title: wipe.title, output: wipe.output }],
      }),
    }
  }
  if (plan.ceilingCount === 0) {
    return {
      result: JSON.stringify({
        status: 'failed',
        message: '有吊顶区域但无法确定轮廓，按 issues 用 toolman_correct_interpretation 补充 polygon 或 label_point 后重新解析',
        issues: plan.issues,
        ...(plan.contourError ? { contour_error: plan.contourError } : {}),
      }),
    }
  }
  const results = await runShapeSteps(plan.steps, context)
  if (wipe) results.unshift(wipe)
  const husks = await dropFlatDuplicateHusks('吊顶_', context, mcpPrefix(plan.steps))
  if (husks) results.push(husks)
  const created = results.filter((item) => item.tool === 'push_pull' && item.ok).length
  const warnings = issueMessages(plan.issues, 'warning')
  return {
    result: JSON.stringify({
      status: shapeStatus(results, created, plan.ceilingCount, warnings.length),
      ceilings_created: created,
      ceilings_expected: plan.ceilingCount,
      warnings,
      failed_steps: failedSteps(results),
    }),
  }
}

function pointCount(value: unknown): number {
  return Array.isArray(value) ? value.length : 0
}

function writeBriefModel(task: AgentTask, args: Record<string, unknown>): HeadlessToolOutcome {
  const brief = typeof args.brief === 'string' && args.brief.trim() ? args.brief : task.goal || task.title || ''
  const compiled = compileBriefModel({
    text: brief,
    rooms: args.rooms,
    ceilingHeightMm: args.ceiling_height_mm,
    wallThicknessMm: args.wall_thickness_mm,
  })
  if (compiled.status !== 'ready' || !compiled.model) {
    return {
      result: JSON.stringify({
        status: 'needs_input',
        missing: compiled.missing,
        assumptions: compiled.assumptions,
        next_step: '向用户确认缺项后再调用 toolman_write_brief_model。不要编造开间、进深或净高。',
      }),
    }
  }
  const path = join(root(task), 'design_model.json')
  writeSplitDesignModel(path, compiled.model)
  return {
    result: JSON.stringify({
      status: 'passed',
      path: 'design_model.json',
      rooms: compiled.rooms.map((room) => room.name),
      wall_count: Object.keys(compiled.model.walls as object).length,
      opening_count: Object.keys(compiled.model.openings as object).length,
      ceiling_height_mm: compiled.ceilingHeightMm,
      assumptions: compiled.assumptions,
      next_step: '调用 toolman_floorplan_model_pipeline 落模。',
    }),
  }
}

function writeVisionGeometry(task: AgentTask, args: Record<string, unknown>): HeadlessToolOutcome {
  const walls = Array.isArray(args.walls) ? args.walls : []
  const rooms = Array.isArray(args.rooms) ? args.rooms : []
  const openings = Array.isArray(args.openings) ? args.openings : []
  const furniture = Array.isArray(args.furniture) ? args.furniture : []
  const problems: string[] = []
  if (walls.length < 4) problems.push('至少写入 4 段相接的墙，包含外墙')
  walls.forEach((wall, index) => {
    const path = wall && typeof wall === 'object' ? (wall as { path?: unknown }).path : null
    if (pointCount(path) < 2) problems.push(`第 ${index + 1} 段墙缺少 path`)
  })
  if (rooms.length === 0) problems.push('至少写入一个房间名称和轮廓')
  if (openings.length === 0) problems.push('至少写入门窗的类型、位置和尺寸')
  if (problems.length > 0) {
    return { result: JSON.stringify({ status: 'error', problems }) }
  }
  const path = join(root(task), VISION_GEOMETRY_PATH)
  mkdirSync(dirname(path), { recursive: true })
  const document = {
    version: 1,
    story_height: typeof args.story_height === 'number' ? args.story_height : null,
    walls,
    rooms,
    openings,
    furniture,
    assumptions: typeof args.assumptions === 'string' ? args.assumptions : '',
    recorded_at: new Date().toISOString(),
  }
  writeFileSync(path, `${JSON.stringify(document, null, 2)}\n`, 'utf8')
  return {
    result: JSON.stringify({
      status: 'written',
      path: VISION_GEOMETRY_PATH,
      counts: { walls: walls.length, rooms: rooms.length, openings: openings.length, furniture: furniture.length },
      next: '程序会重新解析并导入。查看 corrections 以外的墙段是否闭合，以及几何 QA。',
    }),
  }
}
const CORRECTION_OPS = new Set([
  'add_wall',
  'set_wall',
  'remove_wall',
  'add_opening',
  'set_opening',
  'remove_opening',
  'add_room',
  'add_furniture',
  'set_story',
  'add_ceiling_zone',
  'set_ceiling_zone',
  'remove_ceiling_zone',
  'accept_issue',
])

function currentCorrectionSource(projectRoot: string): string {
  for (const relative of ['.toolman/su/floorplan_parse.json', '.toolman/su/source_interpretation.json']) {
    const file = join(projectRoot, relative)
    if (!existsSync(file)) continue
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as {
        source_file?: unknown
        source?: { file?: unknown }
      }
      const value = typeof parsed.source_file === 'string' ? parsed.source_file : parsed.source?.file
      if (typeof value === 'string' && value.trim()) return value.trim()
    } catch {
      continue
    }
  }
  return ''
}

function recordCorrections(task: AgentTask, args: Record<string, unknown>): HeadlessToolOutcome {
  const path = join(root(task), CORRECTIONS_PATH)
  const sourceFile = currentCorrectionSource(root(task))
  let corrections: Array<Record<string, unknown>> = []
  if (existsSync(path)) {
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as { corrections?: unknown; source_file?: unknown }
      const recorded = typeof parsed.source_file === 'string' ? parsed.source_file : ''
      const sameDrawing =
        Boolean(sourceFile) &&
        Boolean(recorded) &&
        recorded.replace(/\\/g, '/').split('/').pop()?.toLowerCase() ===
          sourceFile.replace(/\\/g, '/').split('/').pop()?.toLowerCase()
      const unbound = !recorded && !sourceFile
      if ((sameDrawing || unbound) && Array.isArray(parsed.corrections)) {
        corrections = parsed.corrections as Array<Record<string, unknown>>
      }
    } catch {
      return { result: JSON.stringify({ status: 'error', message: `${CORRECTIONS_PATH} 不是合法 JSON，先修复或删除该文件` }) }
    }
  }
  let next = corrections.reduce((max, item) => {
    const match = /^corr_(\d+)$/.exec(String(item.id ?? ''))
    return match ? Math.max(max, Number(match[1])) : max
  }, 0)
  const removeIds = new Set(Array.isArray(args.remove_ids) ? args.remove_ids.map(String) : [])
  const wallPathLength = (values: unknown): number => {
    const path = values && typeof values === 'object' ? (values as { path?: unknown }).path : null
    if (!Array.isArray(path) || path.length < 2) return 0
    const valid = path.every(
      (pt) => Array.isArray(pt) && pt.length >= 2 && Number.isFinite(Number(pt[0])) && Number.isFinite(Number(pt[1])),
    )
    if (!valid) return 0
    const first = path[0] as unknown[]
    const last = path[path.length - 1] as unknown[]
    return Math.hypot(Number(last[0]) - Number(first[0]), Number(last[1]) - Number(first[1]))
  }
  // Older zero-length add_wall entries were replayed on every parse.
  corrections = corrections.filter(
    (item) => !removeIds.has(String(item.id)) && !(item.op === 'add_wall' && wallPathLength(item.values) < 10),
  )
  const rejected: Array<{ index: number; reason: string }> = []
  const added: string[] = []
  const replaced: string[] = []
  const incoming = Array.isArray(args.corrections) ? args.corrections : []
  incoming.forEach((raw, index) => {
    const item = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null
    const op = typeof item?.op === 'string' ? item.op : ''
    if (!item || !CORRECTION_OPS.has(op)) {
      rejected.push({ index, reason: `不支持的 op：${op || '空'}` })
      return
    }
    if (op.startsWith('set_') || op.startsWith('remove_')) {
      const key = JSON.stringify(item.match ?? {})
      corrections = corrections.filter((old) => {
        const same = old.op === op && JSON.stringify(old.match ?? {}) === key
        if (same) replaced.push(String(old.id))
        return !same
      })
    }
    if (
      op !== 'add_wall' &&
      op !== 'add_ceiling_zone' &&
      op !== 'add_room' &&
      op !== 'add_opening' &&
      op !== 'add_furniture' &&
      op !== 'set_story' &&
      (!item.match || typeof item.match !== 'object')
    ) {
      rejected.push({ index, reason: `${op} 需要 match 定位已有对象` })
      return
    }
    if (op === 'add_wall') {
      if (wallPathLength(item.values) < 10) {
        rejected.push({ index, reason: 'add_wall 需要至少两个不同坐标的 path（长度 ≥ 10mm）' })
        return
      }
    }
    next += 1
    const id = `corr_${String(next).padStart(3, '0')}`
    corrections.push({
      id,
      op,
      match: item.match ?? {},
      values: item.values ?? {},
      note: typeof item.note === 'string' ? item.note : '',
      origin: 'agent_review',
      recorded_at: new Date().toISOString(),
    })
    added.push(id)
  })
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${JSON.stringify({ version: 1, source_file: sourceFile, corrections }, null, 2)}\n`, 'utf8')
  return {
    result: JSON.stringify({
      status: rejected.length > 0 && added.length === 0 && removeIds.size === 0 ? 'error' : 'recorded',
      added,
      removed: [...removeIds],
      ...(replaced.length ? { replaced } : {}),
      rejected,
      total: corrections.length,
      next: '调用 toolman_floorplan_parse_pipeline 重新解析；结果里的 corrections_applied 会显示每条修正是否命中（applied / not_found）。',
    }),
  }
}

function shortPoint(point: unknown): unknown {
  if (!Array.isArray(point)) return point
  return point.slice(0, 2).map((value) => (typeof value === 'number' ? Math.round(value) : value))
}

function shortPath(path: unknown): unknown {
  if (!Array.isArray(path)) return path
  return path.map((point) => shortPoint(point))
}

function readModel(task: AgentTask, args: Record<string, unknown>): HeadlessToolOutcome {
  const path = join(root(task), 'design_model.json')
  const model = readComposedDesignModel(path)
  if (!model) return { result: JSON.stringify({ status: 'missing', path }) }
  const section = typeof args.section === 'string' ? args.section : 'summary'
  if (section === 'walls') {
    const walls = model.walls && typeof model.walls === 'object' ? (model.walls as Record<string, Record<string, unknown>>) : {}
    const wallId = typeof args.wall_id === 'string' ? args.wall_id.trim() : ''
    const brief = (wall: Record<string, unknown> | undefined) =>
      wall
        ? { name: wall.name, path: shortPath(wall.path), thickness: wall.thickness, height: wall.height }
        : null
    if (wallId) {
      const wall = walls[wallId]
      return {
        result: JSON.stringify({
          status: wall ? 'ok' : 'missing',
          section,
          wall_id: wallId,
          data: brief(wall),
        }),
      }
    }
    const index = Object.fromEntries(Object.entries(walls).map(([id, wall]) => [id, brief(wall)]))
    return { result: JSON.stringify({ status: 'ok', section, data: index }) }
  }
  if (section === 'openings') {
    const openings =
      model.openings && typeof model.openings === 'object' ? (model.openings as Record<string, Record<string, unknown>>) : {}
    const index = Object.fromEntries(
      Object.entries(openings).map(([id, opening]) => [
        id,
        {
          name: opening?.name,
          type: opening?.type,
          host_wall: opening?.host_wall,
          offset: opening?.offset,
          width: opening?.width,
          height: opening?.height,
          sill_height: opening?.sill_height,
        },
      ]),
    )
    return { result: JSON.stringify({ status: 'ok', section, data: index }) }
  }
  if (section === 'spaces') {
    const spaces = model.spaces && typeof model.spaces === 'object' ? (model.spaces as Record<string, Record<string, unknown>>) : {}
    const index = Object.fromEntries(
      Object.entries(spaces).map(([id, space]) => [
        id,
        { name: space?.name, wall_ids: space?.wall_ids, footprint: shortPath(space?.footprint) },
      ]),
    )
    return { result: JSON.stringify({ status: 'ok', section, data: index }) }
  }
  if (section !== 'summary') {
    return { result: JSON.stringify({ status: 'ok', section, data: model[section] ?? null }) }
  }
  const metadata = model.metadata && typeof model.metadata === 'object' ? (model.metadata as Record<string, unknown>) : {}
  let importId: string | null = null
  for (const key of ['walls', 'openings', 'spaces']) {
    const collection = model[key]
    if (!collection || typeof collection !== 'object') continue
    for (const entity of Object.values(collection as Record<string, { source?: { import_id?: unknown } }>)) {
      if (typeof entity?.source?.import_id === 'string') {
        importId = entity.source.import_id
        break
      }
    }
    if (importId) break
  }
  return {
    result: JSON.stringify({
      status: 'ok',
      import_id: importId,
      counts: {
        walls: countCollection(model.walls),
        openings: countCollection(model.openings),
        spaces: countCollection(model.spaces),
        components: countCollection(model.components),
      },
      geometry_qa: metadata.geometry_qa ?? null,
      topology: metadata.topology ?? null,
      execution_sync: metadata.execution_sync ?? null,
      scale: model.scale ?? metadata.scale ?? null,
    }),
  }
}

const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
}

const SVG_RENDER_DIR = '.toolman/su/view_cache'

/** SVG previews are rasterised with macOS `sips`; the PNG is reused until the SVG changes. */
function renderSvgToPng(base: string, svgPath: string): string | { error: string } {
  if (process.platform !== 'darwin') return { error: '本机无法把 SVG 转成图片，请查看同目录的 png 预览' }
  const outDir = join(base, SVG_RENDER_DIR)
  const out = join(outDir, `${relative(base, svgPath).replace(/[\\/]/g, '__')}.png`)
  try {
    if (existsSync(out) && statSync(out).mtimeMs >= statSync(svgPath).mtimeMs) return out
    mkdirSync(outDir, { recursive: true })
    execFileSync('/usr/bin/sips', ['-s', 'format', 'png', svgPath, '--out', out], { timeout: 30_000, stdio: 'ignore' })
    return existsSync(out) ? out : { error: 'SVG 转图片失败' }
  } catch (error) {
    return { error: `SVG 转图片失败：${(error as Error).message}` }
  }
}

function viewImage(task: AgentTask, args: Record<string, unknown>): HeadlessToolOutcome {
  const rel = typeof args.path === 'string' ? args.path.trim() : ''
  if (!rel) return { result: JSON.stringify({ status: 'error', message: '缺少 path' }) }
  const base = resolve(root(task))
  let path = resolve(isAbsolute(rel) ? rel : join(base, rel))
  const inside = relative(base, path)
  if (!inside || inside.startsWith('..') || isAbsolute(inside)) {
    return { result: JSON.stringify({ status: 'error', message: '只能查看当前任务工作区内的图片' }) }
  }
  if (!existsSync(path)) return { result: JSON.stringify({ status: 'missing', path: rel }) }
  if (extname(path).toLowerCase() === '.svg') {
    const rendered = renderSvgToPng(base, path)
    if (typeof rendered !== 'string') return { result: JSON.stringify({ status: 'error', path: rel, message: rendered.error }) }
    path = rendered
  }
  const mime = IMAGE_MIME[extname(path).toLowerCase()]
  if (!mime) {
    return {
      result: JSON.stringify({
        status: 'error',
        message: '只能查看 png/jpg/webp/svg。DWG/DXF 先运行矢量解析并查看叠加图；PDF 先转为图片。',
      }),
    }
  }
  const size = statSync(path).size
  if (size > 6_000_000) return { result: JSON.stringify({ status: 'error', message: '图片超过 6MB，先缩小再查看' }) }
  const dataUrl = `data:${mime};base64,${readFileSync(path).toString('base64')}`
  const purpose = typeof args.purpose === 'string' ? args.purpose : ''
  return {
    result: JSON.stringify({ status: 'ok', path: rel, bytes: size, note: '图片已附在下一条消息中，请逐项核对。' }),
    images: [{ label: `[toolman_view_image] ${rel}${purpose ? `：${purpose}` : ''}`, dataUrl }],
  }
}

export async function executeRecipeTool(
  task: AgentTask,
  name: string,
  args: Record<string, unknown>,
  context: ToolExecutionContext,
  options?: { visionSupported?: boolean },
): Promise<HeadlessToolOutcome> {
  if (name === RECIPE_TOOL_NAMES.viewImage && options?.visionSupported === false) {
    return {
      result: JSON.stringify({
        status: 'error',
        message:
          '当前模型不支持图片输入，无法看图。请在设置中换成支持视觉的模型，或在结果中明确标注该图未做视觉核对。',
      }),
    }
  }
  switch (name) {
    case RECIPE_TOOL_NAMES.parse:
      return runVectorParse(task, args)
    case RECIPE_TOOL_NAMES.floors:
      return runFloors(task, args, context)
    case RECIPE_TOOL_NAMES.ceilings:
      return runCeilings(task, context)
    case RECIPE_TOOL_NAMES.finishes:
      return runFinishes(task, args, context)
    case RECIPE_TOOL_NAMES.mep:
      return runMep(task, context)
    case RECIPE_TOOL_NAMES.presentation:
      return runPresentation(task, context, options?.visionSupported === true)
    case RECIPE_TOOL_NAMES.walkthrough:
      return runWalkthrough(task, context)
    case RECIPE_TOOL_NAMES.writeBrief:
      return writeBriefModel(task, args)
    case RECIPE_TOOL_NAMES.writeGeometry:
      return writeVisionGeometry(task, args)
    case RECIPE_TOOL_NAMES.correct:
      return recordCorrections(task, args)
    case RECIPE_TOOL_NAMES.readModel:
      return readModel(task, args)
    case RECIPE_TOOL_NAMES.viewImage:
      return viewImage(task, args)
    case RECIPE_TOOL_NAMES.readSkill: {
      const name = String(args.name ?? '')
      const body = readSkillById(task, name)
      return {
        result: body
          ? body
          : JSON.stringify({ status: 'error', message: `没有名为「${name}」的技能，见系统提示里的技能目录` }),
      }
    }
    case RECIPE_TOOL_NAMES.finish: {
      const gate = evaluateCompletionGate(task)
      return {
        result: JSON.stringify({
          status: gate.ok ? 'finished' : 'blocked',
          open_items: gate.gaps,
        }),
      }
    }
    default:
      return { result: JSON.stringify({ status: 'error', message: `未知配方工具 ${name}` }) }
  }
}
