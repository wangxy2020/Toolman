import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import type { AgentTask, TaskPlan, TaskStepRecord } from '@toolman/shared'
import { buildSketchUpLongTaskGoal, parseToolArgsJsonLenient, resolveTaskStepLane } from '@toolman/shared'

import {
  looksLikeParsedFurniturePlacementGoal,
  looksLikeSketchUpContinueExecuteGoal,
  looksLikeSketchUpFloorplanModelGoal,
  looksLikeSketchUpGoal,
} from '../planner/plan-repair-goals.js'
import {
  dedupeSketchUpHistory,
  demoteIneffectiveSketchUpCompletedSteps,
  normalizeSketchUpStepKey,
  wasSketchUpCadPipelineStepEffective,
} from '../sketchup-history-merge'
import { looksLikeMcpSoftToolFailure } from '../soft-tool-failure'
import { presentDomainFiles, readComposedDesignModel } from '../design-model-files'
import { interpretationCandidates, parseJsonCandidates, parseReportCandidates } from '../floorplan-artifacts'
import { resolveTaskToolWorkingDirectory } from '../task-workspace.service'
import type { DomainOutcome, LongTaskDomainAdapter } from './types'

function stepOutputText(step: TaskStepRecord): string {
  const output = step.output
  if (output && typeof output === 'object') {
    const text = output.text
    if (typeof text === 'string' && text.trim()) return text.trim()
    try {
      return JSON.stringify(output)
    } catch {
      return ''
    }
  }
  return step.error?.trim() || ''
}

function digestHistory(task: AgentTask): TaskStepRecord[] {
  const history = dedupeSketchUpHistory(task.history)
  if (task.metadata?.branchOnlyEdit !== true) return history
  const branch = history.filter((step) => resolveTaskStepLane(step) === 'branch')
  return branch.length > 0 ? branch : history
}

function formatSketchUpDigest(task: AgentTask): string {
  const lines = digestHistory(task)
    .filter((step) => step.kind === 'tool')
    .map((step) => {
      const softFail =
        step.status === 'completed' && !wasSketchUpCadPipelineStepEffective(step)
      const mark =
        softFail || step.status === 'failed'
          ? '✗'
          : step.status === 'completed'
            ? '✓'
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

function statusLabelZh(status: unknown): string {
  if (typeof status !== 'string') return '未知'
  const key = status.toLowerCase()
  if (key === 'success') return '成功'
  if (key === 'partial') return '部分完成'
  if (key === 'failed' || key === 'error') return '失败'
  if (key === 'geometry_qa_failed') return '几何验收未通过'
  if (key === 'cleanup_failed') return '清理失败'
  if (key === 'not_executed') return '未执行'
  if (key === 'post_execution_audit_failed') return '落模后审计失败'
  if (key === 'skipped') return '已跳过'
  if (key === 'dry_run') return '仅预览'
  return status
}

/** Digest for execute_project_model JSON — only call「建模成功」when status==success and QA passed. */
function formatExecuteProjectDigestText(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed.startsWith('{')) return '落模步骤已执行。'
  try {
    const parsed = JSON.parse(trimmed) as {
      status?: unknown
      reason?: unknown
      execution_qa?: {
        created?: unknown
        updated?: unknown
        skipped_dup?: unknown
        failed?: unknown
        A_dup?: unknown
        B_bad_overlap?: unknown
        C_junction?: unknown
        geometry_qa_status?: unknown
        normalized_count?: unknown
        raw_count?: unknown
      }
      geometry_qa?: { passed?: unknown; status?: unknown }
      generation_id?: unknown
    }
    const status = typeof parsed.status === 'string' ? parsed.status : 'unknown'
    const qa = parsed.execution_qa
    const geometryPassed =
      parsed.geometry_qa?.passed === true ||
      parsed.geometry_qa?.status === 'passed' ||
      qa?.geometry_qa_status === 'passed' ||
      (qa == null && status === 'success')
    const lines: string[] = [`状态：${statusLabelZh(status)}`]
    if (typeof parsed.reason === 'string' && parsed.reason.trim()) {
      lines.push(`原因：${parsed.reason.trim()}`)
    }
    if (typeof parsed.generation_id === 'string' && parsed.generation_id.trim()) {
      lines.push(`generation：${parsed.generation_id.trim()}`)
    }
    if (qa) {
      lines.push(
        `墙体：raw=${qa.raw_count ?? '—'} normalized=${qa.normalized_count ?? '—'} ` +
          `created=${qa.created ?? 0} updated=${qa.updated ?? 0} skipped=${qa.skipped_dup ?? 0} failed=${qa.failed ?? 0}`,
      )
      lines.push(
        `几何分级：A重复=${qa.A_dup ?? 0} B异常重叠=${qa.B_bad_overlap ?? 0} C合理交接=${qa.C_junction ?? 0}`,
      )
    }
    if (status === 'success' && geometryPassed) {
      lines.push('建模成功（几何验收通过）。')
    } else {
      lines.push('未报告建模成功：执行状态或几何验收未通过。')
    }
    return lines.join('\n')
  } catch {
    return '落模步骤已执行。'
  }
}

function formatSceneDigestText(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed.startsWith('{')) return '已读取场景信息。'
  try {
    const parsed = JSON.parse(trimmed) as {
      scene_info?: {
        entity_counts?: Record<string, unknown>
        layers?: unknown
      }
      entity_counts?: Record<string, unknown>
      layers?: unknown
      result?: { scene_info?: { entity_counts?: Record<string, unknown>; layers?: unknown } }
    }
    const info =
      parsed.scene_info ||
      parsed.result?.scene_info ||
      (parsed.entity_counts ? parsed : null)
    const counts =
      (info && 'entity_counts' in info ? info.entity_counts : null) ||
      parsed.entity_counts ||
      {}
    const layersRaw =
      (info && 'layers' in info ? info.layers : null) || parsed.layers || []
    const layers = Array.isArray(layersRaw)
      ? layersRaw.map((item) => String(item)).filter(Boolean)
      : []
    const faces = Number(counts.faces ?? 0) || 0
    const edges = Number(counts.edges ?? 0) || 0
    const groups = Number(counts.groups ?? 0) || 0
    const components = Number(counts.components ?? 0) || 0
    const lines = [
      '场景摘要：',
      `面 ${faces} · 边 ${edges} · 群组 ${groups} · 组件 ${components}`,
      layers.length ? `图层：${layers.slice(0, 12).join('、')}${layers.length > 12 ? '…' : ''}` : '图层：（无）',
    ]
    if (groups === 0 && faces === 0) {
      lines.push('场景中没有落模墙体。')
    }
    return lines.join('\n')
  } catch {
    return '已读取场景信息。'
  }
}

function formatOrganizeDigestText(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed.startsWith('{')) return `分组没有完成。${trimmed}`
  try {
    const parsed = JSON.parse(trimmed) as {
      status?: unknown
      error?: unknown
      warning?: unknown
      note?: unknown
      leaf_count?: unknown
      tree?: unknown
      organization?: {
        leaf_count?: unknown
        tree?: unknown
        quality?: { ok?: unknown; other_ratio?: unknown }
      }
      quality?: { ok?: unknown; other_ratio?: unknown }
    }
    const org = parsed.organization && typeof parsed.organization === 'object' ? parsed.organization : {}
    const tree =
      (org.tree && typeof org.tree === 'object' ? org.tree : null) ||
      (parsed.tree && typeof parsed.tree === 'object' ? parsed.tree : null) ||
      {}
    const topKeys = Object.keys(tree as Record<string, unknown>)
    const leafCount =
      (typeof org.leaf_count === 'number' ? org.leaf_count : null) ??
      (typeof parsed.leaf_count === 'number' ? parsed.leaf_count : null) ??
      0
    const qualityOk =
      typeof org.quality?.ok === 'boolean'
        ? org.quality.ok
        : typeof parsed.quality?.ok === 'boolean'
          ? parsed.quality.ok
          : undefined
    const lines = [
      `状态：${statusLabelZh(parsed.status)}`,
      `叶子实体：${leafCount}`,
      `Outliner 顶层：${topKeys.length ? topKeys.join('、') : '（无）'}`,
      '说明：仅创建分组文件夹，不改写叶子组件原名。',
    ]
    if (qualityOk === false) {
      lines.push('分类偏弱（多数落入「其他」或未读到原名）：请打开 Outliner 核对，勿当作完整专业分类清单。')
    }
    if (typeof parsed.warning === 'string' && parsed.warning.trim()) {
      lines.push(parsed.warning.trim())
    }
    if (typeof parsed.error === 'string' && parsed.error.trim()) {
      lines.push(`错误：${parsed.error.trim()}`)
    }
    if (typeof parsed.note === 'string' && parsed.note.trim()) {
      lines.push(parsed.note.trim())
    }
    return lines.join('\n')
  } catch {
    return '分组步骤已执行。'
  }
}

function formatMm(value: unknown): string {
  const n = Number(value)
  if (!Number.isFinite(n)) return '?'
  if (Math.abs(n) >= 1000 && Math.abs(n) % 1000 < 0.5) return `${Math.round(n / 1000)}m`
  if (Math.abs(n) >= 1000) return `${(n / 1000).toFixed(1)}m`
  return `${Math.round(n)}mm`
}

function pathLengthMm(path: unknown): number | null {
  if (!Array.isArray(path) || path.length < 2) return null
  const a = path[0]
  const b = path[path.length - 1]
  if (!Array.isArray(a) || !Array.isArray(b)) return null
  const dx = Number(b[0]) - Number(a[0])
  const dy = Number(b[1]) - Number(a[1])
  if (![dx, dy].every(Number.isFinite)) return null
  return Math.hypot(dx, dy)
}

function displayImportedModelId(id: string): string {
  return id.replace(/^import_\d+_/, '')
}

type DesignModelLike = {
  project_name?: unknown
  metadata?: {
    units?: unknown
    ceiling_height?: unknown
    source_room_ceilings?: Array<{ name?: unknown; ceiling_mm?: unknown }>
    authority?: { topology_gate?: unknown }
    topology?: {
      status?: unknown
      passed?: unknown
      face_count?: unknown
      blockers?: unknown[]
      room_label_coverage?: {
        source_label_count?: unknown
        mapped_count?: unknown
        unmapped_count?: unknown
        unlocated_count?: unknown
        unmapped_labels?: unknown[]
      }
    }
    geometry_qa?: {
      status?: unknown
      passed?: unknown
      blocker_count?: unknown
      blockers?: unknown[]
    }
    opening_resolution?: {
      candidate_count?: unknown
      modeled_count?: unknown
      removed_conflict_count?: unknown
      conflicts?: { removed_openings?: unknown[] }
    }
    wall_layout_prepared?: {
      source_wall_candidate_count?: unknown
      wall_count?: unknown
      removed_by_contained_segment_dedupe?: unknown
      removed_by_thickness_stub_or_cap_cleanup?: unknown
      removed_by_parallel_solid_dedupe?: unknown
    }
    execution_sync?: { status?: unknown; reason?: unknown; details?: { import_id?: unknown } }
  }
  spaces?: Record<string, {
    type?: unknown
    bounds?: { min?: unknown[]; max?: unknown[] }
    source?: { candidate_id?: unknown }
  }>
  walls?: Record<
    string,
    { height?: unknown; thickness?: unknown; path?: unknown; layer?: unknown }
  >
  openings?: Record<string, { type?: unknown; width?: unknown; height?: unknown }>
  quality_flags?: Array<{ code?: unknown; severity?: unknown; message?: unknown }>
}

function readDesignModelFromWorkspace(task: AgentTask): DesignModelLike | null {
  const candidates = new Set<string>()
  try {
    const resolved = resolveTaskToolWorkingDirectory(task)
    if (resolved?.trim()) candidates.add(resolved.trim())
  } catch {
    // ignore — fall back to workspaceRoot
  }
  if (task.workspaceRoot?.trim()) candidates.add(task.workspaceRoot.trim())

  for (const root of candidates) {
    const path = join(root, 'design_model.json')
    if (!existsSync(path)) continue
    const composed = readComposedDesignModel(path)
    if (composed) return composed as DesignModelLike
  }
  return null
}

function parseDesignModelFromStepText(raw: string): DesignModelLike | null {
  const trimmed = raw.trim()
  if (!trimmed.startsWith('{')) return null
  try {
    const parsed = JSON.parse(trimmed) as {
      design_model?: DesignModelLike
      status?: unknown
      import_id?: unknown
      mode?: unknown
      spaces?: DesignModelLike['spaces']
      walls?: DesignModelLike['walls']
    }
    if (parsed.design_model && typeof parsed.design_model === 'object') {
      return parsed.design_model
    }
    if (parsed.spaces || parsed.walls) {
      return parsed as DesignModelLike
    }
    return null
  } catch {
    return null
  }
}

function formatImportMetaFromText(raw: string): string[] {
  const trimmed = raw.trim()
  if (!trimmed.startsWith('{')) return []
  try {
    const parsed = JSON.parse(trimmed.split('\n…')[0] || trimmed) as {
      import_id?: unknown
      status?: unknown
      mode?: unknown
      requested_mode?: unknown
      quality_flags?: { execution_mode?: unknown; note?: unknown }
    }
    const lines: string[] = []
    if (typeof parsed.import_id === 'string' && parsed.import_id.trim()) {
      lines.push(`导入 ID：${parsed.import_id.trim()}`)
    }
    if (parsed.status != null) lines.push(`导入状态：${statusLabelZh(parsed.status)}`)
    if (typeof parsed.mode === 'string' && parsed.mode.trim()) {
      const mode = parsed.mode.trim()
      const requested =
        typeof parsed.requested_mode === 'string' && parsed.requested_mode.trim()
          ? parsed.requested_mode.trim()
          : ''
      lines.push(
        requested && requested !== mode ? `提取模式：${mode}（请求 ${requested}）` : `提取模式：${mode}`,
      )
    }
    return lines
  } catch {
    // Truncated JSON — pull fields with regex.
    const lines: string[] = []
    const importId = trimmed.match(/"import_id"\s*:\s*"([^"]+)"/)?.[1]
    const status = trimmed.match(/"status"\s*:\s*"([^"]+)"/)?.[1]
    const mode = trimmed.match(/"mode"\s*:\s*"([^"]+)"/)?.[1]
    if (importId) lines.push(`导入 ID：${importId}`)
    if (status) lines.push(`导入状态：${statusLabelZh(status)}`)
    if (mode) lines.push(`提取模式：${mode}`)
    return lines
  }
}

function formatDesignModelConfirmDigest(
  model: DesignModelLike,
  importMetaLines: string[] = [],
  designModelPath?: string,
  parsedRoomCeilings: Array<{ name: string; ceiling_mm: number }> = [],
  compact = false,
  inviteConfirm = compact,
): string {
  const spaces = model.spaces && typeof model.spaces === 'object' ? model.spaces : {}
  const walls = model.walls && typeof model.walls === 'object' ? model.walls : {}
  const openings = model.openings && typeof model.openings === 'object' ? model.openings : {}
  const sync = model.metadata?.execution_sync
  const dirty =
    sync?.status === 'dirty' ||
    sync?.reason === 'floorplan_imported' ||
    /import/i.test(String(sync?.reason ?? ''))

  const topology = model.metadata?.topology
  const geometryQa = model.metadata?.geometry_qa
  const topologyRequired = model.metadata?.authority?.topology_gate === 'validated_required'
  const topologyPassed = topology?.passed === true || topology?.status === 'validated'
  const topologyFailed =
    topology?.passed === false ||
    /failed/i.test(String(topology?.status ?? '')) ||
    (topologyRequired && !topologyPassed)
  const geometryFailed =
    geometryQa?.passed === false || /failed/i.test(String(geometryQa?.status ?? ''))
  const qaFailed = topologyFailed || geometryFailed

  const lines: string[] = [
    compact ? '### 落模数据' : '### 提取结果（请确认）：实际落模数据 design_model.json',
  ]
  if (!compact && typeof model.project_name === 'string' && model.project_name.trim()) {
    lines.push(`项目：${model.project_name.trim()}`)
  }
  if (!compact && designModelPath) lines.push(`文件：${designModelPath}`)
  const domainFiles = presentDomainFiles(model as Record<string, unknown>)
  if (!compact && domainFiles.length) lines.push(`分领域文件：${domainFiles.join('、')}`)
  if (!compact && model.metadata?.units != null) lines.push(`坐标单位：${String(model.metadata.units)}`)
  for (const meta of importMetaLines) lines.push(meta)
  if (sync?.status != null) {
    lines.push(
      `落模同步：${String(sync.status)}${sync.reason ? `（${String(sync.reason)}）` : ''}`,
    )
  }
  const roomCeilings = Array.isArray(model.metadata?.source_room_ceilings)
    ? model.metadata.source_room_ceilings.filter(
        (item) => item && typeof item.ceiling_mm === 'number' && item.ceiling_mm > 0,
      )
    : parsedRoomCeilings
  if (!compact && roomCeilings.length) {
    const heights = [...new Set(roomCeilings.map((item) => Number(item.ceiling_mm)))]
    const names = [...new Set(roomCeilings.map((item) => String(item.name || '房间')))]
    if (heights.length === 1) {
      lines.push(`图纸房间净高（${names.length} 个标注）：${formatMm(heights[0])}`)
    } else {
      lines.push(
        `图纸房间净高：${roomCeilings
          .slice(0, 8)
          .map((item) => `${String(item.name || '房间')} ${formatMm(item.ceiling_mm)}`)
          .join('、')}`,
      )
    }
  }
  if (model.metadata?.ceiling_height != null) {
    const modelHeight = Number(model.metadata.ceiling_height)
    const sourceHeights = [...new Set(roomCeilings.map((item) => Number(item.ceiling_mm)))]
    const mismatch = sourceHeights.length === 1 && sourceHeights[0] !== modelHeight
    lines.push(
      `模型默认净高：${formatMm(modelHeight)}${mismatch ? `（与图纸标注 ${formatMm(sourceHeights[0])} 不一致，当前落模数据未同步）` : ''}`,
    )
  }

  const spaceEntries = Object.entries(spaces)
  const extentOnlyCandidate =
    spaceEntries.length === 1 && Boolean(spaceEntries[0]?.[1]?.source?.candidate_id)
  lines.push(
    extentOnlyCandidate
      ? '空间外包候选：1（不是已识别房间数）'
      : `空间：${spaceEntries.length}`,
  )
  if (compact) {
    lines.push(`墙体：${Object.keys(walls).length} · 门窗洞口：${Object.keys(openings).length}`)
  }
  const roomLabelCoverage = topology?.room_label_coverage
  if (
    !compact &&
    roomLabelCoverage &&
    Number.isFinite(Number(roomLabelCoverage.source_label_count))
  ) {
    lines.push(
      `图纸房间名称 ${Number(roomLabelCoverage.source_label_count)} 个；拓扑空间 ${Number(topology?.face_count ?? 0)} 个；标签映射 ${Number(roomLabelCoverage.mapped_count ?? 0)} 个，未映射 ${Number(roomLabelCoverage.unmapped_count ?? 0)} 个。`,
    )
  }
  for (const [id, space] of compact ? [] : spaceEntries.slice(0, 8)) {
    const min = space?.bounds?.min
    const max = space?.bounds?.max
    const w =
      Array.isArray(min) && Array.isArray(max) ? Number(max[0]) - Number(min[0]) : NaN
    const d =
      Array.isArray(min) && Array.isArray(max) ? Number(max[1]) - Number(min[1]) : NaN
    const h =
      Array.isArray(min) && Array.isArray(max) ? Number(max[2]) - Number(min[2]) : NaN
    const dims =
      [w, d, h].every(Number.isFinite) ? `${formatMm(w)} × ${formatMm(d)} × ${formatMm(h)}` : '尺寸未知'
    const type = typeof space?.type === 'string' && space.type.trim() ? space.type.trim() : 'space'
    const displayId = extentOnlyCandidate ? '户型外包候选' : displayImportedModelId(id)
    lines.push(`- ${displayId}（${type}）：${dims}`)
  }
  if (!compact && spaceEntries.length > 8) lines.push(`- …另有 ${spaceEntries.length - 8} 个空间`)

  const wallEntries = Object.entries(walls)
  if (!compact) lines.push(`墙体：${wallEntries.length}`)
  const wallPreparation = model.metadata?.wall_layout_prepared
  if (
    wallPreparation &&
    Number.isFinite(Number(wallPreparation.source_wall_candidate_count)) &&
    Number(wallPreparation.source_wall_candidate_count) !== wallEntries.length
  ) {
    lines.push(
      `墙线候选 ${Number(wallPreparation.source_wall_candidate_count)} 段，落模墙体 ${wallEntries.length} 面；共线重复 ${Number(wallPreparation.removed_by_contained_segment_dedupe ?? 0)} 段、墙厚端帽/短筋 ${Number(wallPreparation.removed_by_thickness_stub_or_cap_cleanup ?? 0)} 段、平行实体重复 ${Number(wallPreparation.removed_by_parallel_solid_dedupe ?? 0)} 面已规范化。`,
    )
  }
  const points = wallEntries.flatMap(([, wall]) =>
    Array.isArray(wall?.path)
      ? wall.path.filter((point): point is number[] =>
          Array.isArray(point) &&
          point.length >= 2 &&
          Number.isFinite(Number(point[0])) &&
          Number.isFinite(Number(point[1])),
        )
      : [],
  )
  if (points.length) {
    const xs = points.map((point) => Number(point[0]))
    const ys = points.map((point) => Number(point[1]))
    lines.push(
      `墙体坐标范围：X ${formatMm(Math.min(...xs))}～${formatMm(Math.max(...xs))}，` +
        `Y ${formatMm(Math.min(...ys))}～${formatMm(Math.max(...ys))}`,
    )
  }
  for (const [id, wall] of compact ? [] : wallEntries.slice(0, 12)) {
    const len = pathLengthMm(wall?.path)
    const bits = [
      len != null ? `长 ${formatMm(len)}` : null,
      wall?.height != null ? `高 ${formatMm(wall.height)}` : null,
      wall?.thickness != null ? `厚 ${formatMm(wall.thickness)}` : null,
    ].filter(Boolean)
    lines.push(`- ${displayImportedModelId(id)}${bits.length ? `：${bits.join(' · ')}` : ''}`)
  }
  if (!compact && wallEntries.length > 12) lines.push(`- …另有 ${wallEntries.length - 12} 面墙`)

  const openingEntries = Object.entries(openings)
  if (!compact) lines.push(`门窗洞口：${openingEntries.length}`)
  const openingResolution = model.metadata?.opening_resolution
  if (
    openingResolution &&
    Number.isFinite(Number(openingResolution.candidate_count)) &&
    Number(openingResolution.candidate_count) !== openingEntries.length
  ) {
    lines.push(
      `洞口识别候选 ${Number(openingResolution.candidate_count)} 个；当前建模 ${openingEntries.length} 个；冲突剔除 ${Number(openingResolution.removed_conflict_count ?? 0)} 个。`,
    )
  }
  for (const [id, opening] of compact ? [] : openingEntries.slice(0, 12)) {
    const type =
      typeof opening?.type === 'string' && opening.type.trim() ? opening.type.trim() : 'opening'
    const bits = [
      opening?.width != null ? `宽 ${formatMm(opening.width)}` : null,
      opening?.height != null ? `高 ${formatMm(opening.height)}` : null,
    ].filter(Boolean)
    lines.push(`- ${displayImportedModelId(id)}（${type}）${bits.length ? `：${bits.join(' · ')}` : ''}`)
  }
  if (!compact && openingEntries.length > 12) lines.push(`- …另有 ${openingEntries.length - 12} 个洞口`)

  if (topology?.status != null || geometryQa?.status != null) {
    lines.push(
      `拓扑校验：${topology?.status == null ? '未记录' : String(topology.status)}（闭合空间 ${topology?.face_count ?? '未知'}）`,
    )
    lines.push(
      `几何 QA：${geometryQa?.status == null ? '未记录' : String(geometryQa.status)}（阻断项 ${geometryQa?.blocker_count ?? '未知'}）`,
    )
    const blockers = [
      ...(Array.isArray(topology?.blockers) ? topology.blockers : []),
      ...(Array.isArray(geometryQa?.blockers) ? geometryQa.blockers : []),
    ]
    for (const blocker of blockers.slice(0, 5)) {
      if (typeof blocker === 'string') lines.push(`- QA 阻断：${blocker}`)
      else if (blocker && typeof blocker === 'object') {
        const item = blocker as { relation?: unknown; detail?: unknown }
        lines.push(`- QA 阻断：${String(item.detail ?? item.relation ?? '需要检查')}`)
      }
    }
  }

  const flags = Array.isArray(model.quality_flags) ? model.quality_flags : []
  if (!compact && flags.length > 0) {
    lines.push('质量提示：')
    for (const flag of flags.slice(0, 6)) {
      const code = typeof flag?.code === 'string' ? flag.code : 'flag'
      const msg = typeof flag?.message === 'string' && flag.message.trim() ? flag.message.trim() : code
      lines.push(`- ${msg}`)
    }
  }

  const looksCoarseShell =
    Object.keys(walls).length <= 4 &&
    Object.keys(openings).length === 0 &&
    Object.keys(spaces).length <= 1 &&
    (dirty || /import|floorplan/i.test(String(sync?.reason ?? '')))

  if (qaFailed) {
    lines.push('')
    lines.push(
      compact
        ? '建模数据校验未通过，当前不得继续落模。请按上面的阻断项修正后再确认。'
        : '⛔ 建模数据校验未通过，当前不得继续落模。请依据上面的 QA 阻断项修正解析/几何数据，重新生成并核对 design_model.json。',
    )
  } else if (looksCoarseShell) {
    lines.push('')
    lines.push(
      compact
        ? '当前落模数据仍是 coarse 占位壳，不能当作已读懂图纸。'
        : '⚠ 以上更像 coarse 占位壳（非测绘图级识别）。若目标是「解析/提取可建模信息」，请先查看矢量识别报告 `scripts/su_phases/floorplan_parse_report.md`，不要把本壳当作已读懂图纸。',
    )
  } else if (dirty) {
    lines.push('')
    lines.push(
      inviteConfirm
        ? compact
          ? '尚未写入 SketchUp。核对后回复「继续落模」或「下一阶段」。'
          : '尚未写入 SketchUp 场景几何。请核对以上实际落模数据及文件；确认后回复「继续落模」或「下一阶段」。'
        : '尚未写入 SketchUp。',
    )
  }

  return lines.join('\n')
}

function taskWorkspaceRoots(task: AgentTask): string[] {
  const candidates = new Set<string>()
  try {
    const resolved = resolveTaskToolWorkingDirectory(task)
    if (resolved?.trim()) candidates.add(resolved.trim())
  } catch {
    // ignore
  }
  if (task.workspaceRoot?.trim()) candidates.add(task.workspaceRoot.trim())
  return [...candidates]
}

function readWorkspaceJson(task: AgentTask, relatives: string[]): Record<string, unknown> | null {
  for (const root of taskWorkspaceRoots(task)) {
    for (const rel of relatives) {
      const path = join(root, rel)
      if (!existsSync(path)) continue
      try {
        const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>
        }
      } catch {
        continue
      }
    }
  }
  return null
}

function asRecordList(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value)
    ? value.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
    : []
}

function confirmationPending(task: AgentTask): string[] {
  const raw = task.metadata?.floorplanConfirmation
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return []
  const pending = (raw as { pending?: unknown }).pending
  return Array.isArray(pending)
    ? pending.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map((item) => item.trim())
    : []
}

function confirmationAutoFixedCount(task: AgentTask): number {
  const raw = task.metadata?.floorplanConfirmation
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 0
  const count = Number((raw as { autoFixedCount?: unknown }).autoFixedCount)
  return Number.isFinite(count) && count > 0 ? count : 0
}

function reportFact(report: string | null, pattern: RegExp): string | null {
  if (!report) return null
  const match = report.match(pattern)
  return match?.[1]?.trim() || null
}

function formatCompactParseConfirm(task: AgentTask, reportMd: string | null): string {
  const parse = readWorkspaceJson(task, parseJsonCandidates())
  const interpretation = readWorkspaceJson(task, interpretationCandidates())
  const walls = asRecordList(interpretation?.walls)
  const openings = asRecordList(interpretation?.openings)
  const rooms = asRecordList(interpretation?.rooms)
  const furniture = asRecordList(interpretation?.furniture)
  const wallCount = Number(parse?.wall_segment_count)
  const furnitureCount = Number(parse?.furniture_item_count)
  const roomTexts = Array.isArray(parse?.room_texts) ? parse.room_texts : null
  const lines = ['### 图纸识别（请确认）']
  const source = typeof parse?.source_file === 'string' ? parse.source_file.trim() : ''
  if (source) lines.push(`源文件：${source}`)
  const counts = [
    `墙段 ${Number.isFinite(wallCount) ? wallCount : walls.length}`,
    `房间 ${rooms.length || (roomTexts ? roomTexts.length : 0)}`,
    `洞口 ${openings.length}`,
    `家具 ${Number.isFinite(furnitureCount) ? furnitureCount : furniture.length}`,
  ]
  lines.push(`识别结果：${counts.join(' · ')}`)

  const extent = parse?.extent && typeof parse.extent === 'object' ? (parse.extent as Record<string, unknown>) : null
  const width = Number(extent?.width_mm ?? extent?.width)
  const depth = Number(extent?.depth_mm ?? extent?.depth)
  if (Number.isFinite(width) && Number.isFinite(depth) && width > 0 && depth > 0) {
    lines.push(`外接范围约：${formatMm(width)} × ${formatMm(depth)}`)
  } else {
    const extentLine = reportFact(reportMd, /外接范围约?：\s*(.+)$/m)
    if (extentLine) lines.push(`外接范围约：${extentLine}`)
  }

  const ceilings = asRecordList(parse?.room_ceilings).filter((item) => Number(item.ceiling_mm) > 0)
  if (ceilings.length) {
    const heights = [...new Set(ceilings.map((item) => Number(item.ceiling_mm)))]
    if (heights.length === 1) {
      lines.push(`房间净高：${formatMm(heights[0])}（${ceilings.length} 个标注）`)
    } else {
      lines.push(
        `房间净高：${ceilings
          .slice(0, 6)
          .map((item) => `${String(item.name || '房间')} ${formatMm(item.ceiling_mm)}`)
          .join('、')}`,
      )
    }
  }

  const pairing = parse?.wall_face_pairing && typeof parse.wall_face_pairing === 'object'
    ? (parse.wall_face_pairing as Record<string, unknown>)
    : null
  const thicknesses = asRecordList(pairing?.thickness_mm)
  if (thicknesses.length) {
    lines.push(
      `墙厚：${thicknesses
        .slice(0, 4)
        .map((item) => `${formatMm(item.thickness)}×${Number(item.count) || 0}`)
        .join('、')}`,
    )
  }

  if (parse?.modeling_allowed === false || interpretation?.modeling_allowed === false) {
    lines.push('尺度、宿主或闭合尚未全部确认，确认前不落模。')
  }

  const pendingFromMeta = confirmationPending(task)
  const pendingFromIssues = asRecordList(interpretation?.quality_issues ?? parse?.quality_issues)
    .filter((issue) => issue.severity === 'warning' || issue.severity === 'blocker')
    .map((issue) => (typeof issue.message === 'string' ? issue.message.trim() : ''))
    .filter(Boolean)
  const pending = [...new Set(pendingFromMeta.length ? pendingFromMeta : pendingFromIssues)]
  if (pending.length) {
    lines.push(`落模前请确认 ${pending.length} 项：`)
    for (const [index, message] of pending.slice(0, 8).entries()) {
      lines.push(`${index + 1}. ${message}`)
    }
    if (pending.length > 8) lines.push(`其余 ${pending.length - 8} 项见报告「自检问题」。`)
  } else if (task.metadata?.awaitingFloorplanConfirm === true) {
    lines.push('自检没有待确认项。')
  }

  const autoFixed = confirmationAutoFixedCount(task)
  if (autoFixed > 0) lines.push(`脚本已自动处理 ${autoFixed} 项。`)
  lines.push('确认以上数量、净高和待确认项后即可落模。')
  return lines.join('\n')
}

function readFloorplanParseReport(task: AgentTask): string | null {
  for (const root of taskWorkspaceRoots(task)) {
    for (const rel of parseReportCandidates()) {
      const path = join(root, rel)
      if (!existsSync(path)) continue
      try {
        const text = readFileSync(path, 'utf8').trim()
        if (text.length >= 40) return text
      } catch {
        continue
      }
    }
  }
  return null
}

function readModelPreviewPath(task: AgentTask, preferDesignModel: boolean): string | null {
  const names = preferDesignModel
    ? ['design_model_preview.svg']
    : ['floorplan_wall_overlay.png']
  for (const root of taskWorkspaceRoots(task)) {
    for (const name of names) {
      const path = join(root, 'scripts/su_phases', name)
      if (existsSync(path)) return path
    }
  }
  return null
}

function readRoomCeilingsFromParseReport(
  report: string | null,
): Array<{ name: string; ceiling_mm: number }> {
  if (!report) return []
  const section = report.match(/## 房间净高[\s\S]*?(?=\n## |\s*$)/)?.[0] ?? ''
  return [...section.matchAll(/^\s*-\s*(.+?)：室内净高\s*(\d{3,4})\s*mm\s*$/gm)].map(
    (match) => ({ name: match[1]!.trim(), ceiling_mm: Number(match[2]) }),
  )
}

function formatSketchUpBody(task: AgentTask): string {
  const unique = digestHistory(task).filter((step) => step.kind === 'tool')
  const isParseStep = (step: (typeof unique)[number]) => {
    const toolName = String(step.input?.toolName ?? '')
    const short = toolName.split('__').pop() || toolName
    if (/toolman_floorplan_vector_parse|toolman_floorplan_parse_pipeline/i.test(short)) return true
    if (!/^bash$/i.test(short)) return false
    const argsJson = typeof step.input?.argsJson === 'string' ? step.input.argsJson : ''
    return /floorplan_parse|ezdxf|dwg2dxf/i.test(argsJson)
  }
  const isVectorParseCommand = (step: (typeof unique)[number]) => {
    const toolName = String(step.input?.toolName ?? '')
    const short = toolName.split('__').pop() || toolName
    if (/toolman_floorplan_vector_parse/i.test(short)) return true
    if (!/^bash$/i.test(short)) return false
    const argsJson = typeof step.input?.argsJson === 'string' ? step.input.argsJson : ''
    return /floorplan_parse|ezdxf|dwg2dxf/i.test(argsJson)
  }
  const parseBash = [...unique].reverse().find((step) => step.status === 'completed' && isParseStep(step))
  const failedParseBash = [...unique].reverse().find((step) => step.status === 'failed' && isVectorParseCommand(step))
  const importStep = [...unique]
    .reverse()
    .find(
      (step) =>
        step.status === 'completed' &&
        /import_source_pipeline|import_floorplan_to_model/i.test(
          String(step.input?.toolName ?? ''),
        ),
    )
  const failedImportStep = [...unique]
    .reverse()
    .find(
      (step) =>
        step.status === 'failed' &&
        /import_source_pipeline|import_floorplan_to_model/i.test(
          String(step.input?.toolName ?? ''),
        ),
    )
  const projectState = [...unique]
    .reverse()
    .find(
      (step) =>
        step.status === 'completed' &&
        /get_project_state/i.test(String(step.input?.toolName ?? '')),
    )
  const scene = [...unique]
    .reverse()
    .find(
      (step) =>
        step.status === 'completed' &&
        (normalizeSketchUpStepKey(step.title) === 'scene' ||
          /get_scene_info/i.test(String(step.input?.toolName ?? ''))),
    )
  const organize = [...unique]
    .reverse()
    .find(
      (step) =>
        (step.status === 'completed' || step.status === 'failed') &&
        normalizeSketchUpStepKey(step.title) === 'organize',
    )
  const executeStep = [...unique]
    .reverse()
    .find(
      (step) =>
        (step.status === 'completed' || step.status === 'failed') &&
        /execute_project_model/i.test(String(step.input?.toolName ?? '')),
    )

  const parts: string[] = []
  const goal = task.goal || ''
  const furniturePlacement =
    looksLikeParsedFurniturePlacementGoal(goal) ||
    looksLikeParsedFurniturePlacementGoal(task.title || '')
  const continueModel =
    !furniturePlacement &&
    (looksLikeSketchUpFloorplanModelGoal(goal) ||
      looksLikeSketchUpFloorplanModelGoal(task.title || '') ||
      looksLikeSketchUpContinueExecuteGoal(goal) ||
      looksLikeSketchUpContinueExecuteGoal(task.title || ''))
  const ranExecuteOrScene = unique.some(
    (step) =>
      step.status === 'completed' &&
      wasSketchUpCadPipelineStepEffective(step) &&
      (/execute_project_model/i.test(String(step.input?.toolName ?? '')) ||
        normalizeSketchUpStepKey(step.title) === 'scene' ||
        /get_scene_info/i.test(String(step.input?.toolName ?? ''))),
  )
  const workspaceReportMd = failedParseBash ? null : readFloorplanParseReport(task)
  // The report on disk belongs to whichever task last parsed; only this task's parse may show it.
  const reportMd = parseBash ? workspaceReportMd : null
  const wallOverlayPreviewPath = failedImportStep
    ? null
    : readModelPreviewPath(task, Boolean(importStep))
  // Continue/modeling must not dump the same report and ask again.
  const askParseConfirm =
    task.status === 'completed' && Boolean(reportMd || parseBash) && !continueModel && !ranExecuteOrScene
  if (failedParseBash) {
    parts.push('本次图纸解析命令失败，未生成可确认的解析结果；不会展示工作区中的旧解析报告。')
  }
  if (askParseConfirm && (reportMd || parseBash)) {
    parts.push(formatCompactParseConfirm(task, reportMd))
  } else if (workspaceReportMd && continueModel && !ranExecuteOrScene) {
    parts.push('已采用既有识别报告（不再重新确认），继续落模。')
  }

  const importOutputStep = importStep ?? failedImportStep
  const importOut = importOutputStep ? stepOutputText(importOutputStep) : ''
  const importSoftFailed = Boolean(importOutputStep && looksLikeMcpSoftToolFailure(importOut))
  const importMeta =
    importStep && !importSoftFailed ? formatImportMetaFromText(importOut) : []
  const fromState = projectState
    ? parseDesignModelFromStepText(stepOutputText(projectState))
    : null
  // Only show design_model when this task actually imported it or queried
  // project state. A parse-only task must not inherit an older model from disk.
  const fromDisk = importStep || projectState ? readDesignModelFromWorkspace(task) : null
  const designModel = fromDisk || fromState
  const qaPreviewPath =
    importStep && !failedImportStep ? readModelPreviewPath(task, true) : wallOverlayPreviewPath
  if (importSoftFailed) {
    parts.push(
      `### 导入失败\n${importOut}\n\n请确认工作区和源文件路径后重试。该任务没有生成 design_model.json 几何预览；PNG/SVG 识别叠加图仅用于检查解析线条，不代表实际落模数据。`,
    )
  } else if (designModel && (importStep || projectState || fromDisk)) {
    let designModelPath: string | undefined
    try {
      const root = resolveTaskToolWorkingDirectory(task) || task.workspaceRoot
      if (root?.trim()) designModelPath = join(root.trim(), 'design_model.json')
    } catch {
      // Keep the data digest visible even if path resolution is unavailable.
    }
    parts.push(
      formatDesignModelConfirmDigest(
        designModel,
        importMeta,
        designModelPath,
        readRoomCeilingsFromParseReport(workspaceReportMd),
        askParseConfirm,
        task.status === 'completed',
      ),
    )
  } else if (importStep) {
    if (/Floorplan import failed|import failed|source_path/i.test(importOut)) {
      parts.push(
        `### 提取失败\n${importOut}\n\n请重新解析图纸（矢量识别），不要把失败导入当作识别结果。`,
      )
    } else {
      const metaLines = importMeta.length
        ? importMeta
        : ['导入工具已返回，但当前未能读取项目目录中的 design_model.json。']
      parts.push(
        [
          '### 实际落模数据不可用',
          ...metaLines,
          '未能读取并展示 design_model.json 前，请勿确认落模；先检查工作目录和导入工具返回的文件路径。',
        ].join('\n'),
      )
    }
  }

  if (!askParseConfirm && qaPreviewPath?.endsWith('design_model_preview.svg')) {
    parts.push(
      'design_model.json 实际落模几何预览（含该文件记录的拓扑/几何 QA 状态）已附在消息下方。',
    )
  } else if (!askParseConfirm && wallOverlayPreviewPath?.endsWith('floorplan_wall_overlay.png') && parseBash) {
    parts.push('墙体识别叠加图已附在消息下方。')
  } else if (askParseConfirm && (qaPreviewPath || wallOverlayPreviewPath)) {
    parts.push('识别预览已附在消息下方。')
  }

  if (continueModel && !executeStep) {
    parts.push('本次没有执行 execute_project_model，SketchUp 中尚未写入墙体。')
  }
  if (executeStep) {
    const text = stepOutputText(executeStep)
    if (text) parts.push(`### 落模执行\n${formatExecuteProjectDigestText(text)}`)
  }
  if (scene) {
    const text = stepOutputText(scene)
    if (text) parts.push(`### 建模结果（场景）\n${formatSceneDigestText(text)}`)
  }
  if (organize) {
    const text = stepOutputText(organize)
    if (text) parts.push(`### 分组结果\n${formatOrganizeDigestText(text)}`)
  }
  return parts.join('\n\n')
}

export const sketchUpDomainAdapter: LongTaskDomainAdapter = {
  id: 'sketchup',
  match(goal: string) {
    return looksLikeSketchUpGoal(goal)
  },
  buildGoal(userText, prior) {
    return buildSketchUpLongTaskGoal(userText, prior)
  },
  reuseSessionTask: false,
  repairPlan(plan: TaskPlan, _task: AgentTask): TaskPlan {
    // SketchUp chat/resume runs in agent-loop; do not rewrite plans here.
    // Legacy builders remain in plan-repair-sketchup.ts for tests / recipes only.
    return plan
  },
  mergeHistoryOnRetry(_task, _plan, priorHistory) {
    // SketchUp retries resume in the tool-calling loop. Keep observed history;
    // do not inject a fixed execute checklist.
    return dedupeSketchUpHistory(demoteIneffectiveSketchUpCompletedSteps(priorHistory))
  },
  formatOutcome(task: AgentTask): DomainOutcome {
    return {
      digest: formatSketchUpDigest(task),
      body: formatSketchUpBody(task),
    }
  },
  softSkipStep(step, error) {
    const toolName = typeof step.input?.toolName === 'string' ? step.input.toolName : ''
    if (/截图存档|capture_design/i.test(step.title) || /capture_design/i.test(toolName)) {
      return true
    }
    // Organize before execute burns the run; skip so落模 can still proceed.
    if (
      /organize_project_entities/i.test(toolName) &&
      /Run execute_project_model first|No entities with entity_id to organize|No design_model\.json and scene query returned no entities|Bridge batch failed while organizing|Failed to explode prior organize folders|Failed to flatten prior Outliner folders/i.test(
        error,
      )
    ) {
      return true
    }
    // Branch edits must fail visibly when args/selection are missing — do not soft-skip.
    if (step.lane === 'branch') {
      return false
    }
    // Soft-skip empty hallucinated primitives so one bad optional step does not abort the run.
    const argsJson = typeof step.input?.argsJson === 'string' ? step.input.argsJson : '{}'
    const args = parseToolArgsJsonLenient(argsJson)
    const emptyOrSparse = Object.keys(args).length === 0
    if (
      emptyOrSparse &&
      /place_component|place_lighting|apply_material|move_entity|rotate_entity|scale_entity|create_door|create_window|create_box|copy_entity/i.test(
        toolName,
      )
    ) {
      return true
    }
    if (
      /Field required|validation error|缺少 path|缺少 entity_ids|缺少 delta_|缺少 component_name|缺少 material|缺少 import_id/i.test(
        error,
      ) &&
      /place_component|place_lighting|apply_material|move_entity|rotate_entity|scale_entity|create_door|create_window|create_box|copy_entity|delete_entity|rename_entity|set_layer|resolve_entities|query_entities|measure_clearance|extract_floorplan_source|review_import_stages|prepare_import_source/i.test(
        toolName,
      )
    ) {
      return true
    }
    return false
  },
  orchestrationProfile: { reflectAfterBatch: true },
}
