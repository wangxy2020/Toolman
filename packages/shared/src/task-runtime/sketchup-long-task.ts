export type SketchUpLongTaskDetectOptions = {
  /** Assistant has sketchup-mcp-server (or equivalent) enabled. */
  hasSketchUpMcp?: boolean
}

/**
 * Detect when a chat turn should attach L2 long-task orchestration
 * (plan → task progress → phased SketchUp steps) instead of L1 tool-loop.
 */
export function shouldAttachSketchUpLongTask(
  userText: string,
  priorAssistantText?: string | null,
  options?: SketchUpLongTaskDetectOptions,
): boolean {
  const text = userText.trim()
  if (!text) return false

  const prior = priorAssistantText?.trim() ?? ''
  const hasSketchUpMcp = Boolean(options?.hasSketchUpMcp)

  if (
    /sketchup|\bsu\b|建模|落模|平面图|户型|dwg|dxf|建模路径|门窗|吊顶|图纸|五金|灯具|立方体|正方体|长方体|create_box|create_wall|create_door|create_window|create_stairs/i.test(
      text,
    )
  ) {
    return true
  }

  if (looksLikeSketchUpPrimitiveCreate(text)) return true

  // "继续刚才的步骤 / 继续未完成步骤" — common after modeling Q&A
  if (/继续|未完成步骤|下一步|进行第|开始吧|执行吧|按计划|按路径/i.test(text)) {
    if (hasSketchUpMcp) return true
    if (/建模|SketchUp|\bsu\b|门窗|户型|图纸|P[1-6]|建议的建模路径/i.test(prior)) return true
  }

  const looksLikeConfirm =
    /请按照|按上面|按你|开始执行|开始建模|确认|按.*路径|建议的建模路径/i.test(text)
  if (looksLikeConfirm) {
    if (/建模|图纸|家具|门窗|墙|地面|吊顶|P[1-6]|户型/i.test(text)) return true
    // Only when prior actually proposed an executable modeling path — not a
    // finished report that merely mentions「su test1」.
    if (/建议的建模路径|建模路径|请确认|按.*路径执行|P1\s*[桥接]|开始建模/i.test(prior)) {
      return true
    }
  }

  // SketchUp MCP on: only attach L2 for modeling / continue / small edits — not pure Q&A.
  if (hasSketchUpMcp) {
    if (/^(你好|在吗|谢谢|好的|嗯+|ok|OK|hi|hello)[.!。！]?$/i.test(text)) return false
    if (looksLikeSketchUpPrimitiveCreate(text)) return true
    if (looksLikeSketchUpIncrementalEdit(text) || looksLikeSketchUpOrganizeOnly(text)) return true
    if (
      /房间|空间|墙|地面|吊顶|家具|软装|组件|落模|建模|门窗|五金|灯具|截图|渲染|整理|分组|群组|移动|旋转|材质|立方体|正方体|长方体|盒子|楼梯|create_box|create_wall/i.test(
        text,
      )
    ) {
      return true
    }
    // Bare「确认/好的」only attach when prior actually proposed a modeling path —
    // not every SketchUp-related prior reply (avoids fat L2 on acknowledgement).
    if (
      /^(确认|确定|好的|可以|行|开始吧|执行吧|按路径|按上面)[.!。！]?$/i.test(text) &&
      /建议的建模路径|建模路径|开始执行|P1\s*|按平面图|识别完成|落模前请确认|请确认|识别报告|floorplan_parse_report/i.test(
        prior,
      )
    ) {
      return true
    }
    return false
  }

  return false
}

const SKETCHUP_HARD_REBUILD_RE =
  /重新建模|从头建模|从零|整套建模|完整建模|全部重做|重新落模|清空模型|重建模型|重新开始/i

const SKETCHUP_NEW_MODEL_RE =
  /按平面图|按户型|导入.*图纸|建议的建模路径|按.*建模路径|P1\s*[桥接]|开始建模/i

const SKETCHUP_EDIT_RE =
  /移动|挪|左移|右移|上移|下移|旋转|缩放|改色|换材质|材质|微调|修改|调整.*位置|往.*移|偏移|抬高|降低|加高|缩短|加长|换成|替换|补上|去掉|隐藏|显示|改成|改下|改一下|改名|重命名|命名|把门把手|门把手|把手|稍微|一点|\d+\s*(cm|mm|米|厘米|毫米)/i

const SKETCHUP_ORGANIZE_RE =
  /分组|群组|三级群组|按类型|按名称|整理.*(?:组件|实体|模型)|Outliner|organize|重新分类|创建群组/i

/**
 * Outliner / component grouping only — must not restart import/rebuild trunk.
 */
export function looksLikeSketchUpOrganizeOnly(text: string): boolean {
  const t = text.trim()
  if (!t) return false
  if (SKETCHUP_HARD_REBUILD_RE.test(t)) return false
  // Continue-after-import / next-stage modeling must execute, not organize-only.
  if (
    /下一阶段|继续落模|继续建模|落模到|围护落模|结构化(?:信息)?(?:提取)?(?:和|与|并)?建模|建模的下一步|基于现有.*(?:建模|落模)/i.test(
      t,
    )
  ) {
    return false
  }
  if (SKETCHUP_NEW_MODEL_RE.test(t) && !SKETCHUP_ORGANIZE_RE.test(t)) return false
  return SKETCHUP_ORGANIZE_RE.test(t)
}

/**
 * Full rebuild / new modeling run — should wipe trunk and re-run P1–P8.
 * Used to negate incremental branch-only edits.
 */
export function looksLikeSketchUpFullRebuild(text: string): boolean {
  const t = text.trim()
  if (!t) return false
  if (SKETCHUP_HARD_REBUILD_RE.test(t)) return true
  // Floorplan / path language is a rebuild only when there is no tweak/organize verb.
  if (
    SKETCHUP_NEW_MODEL_RE.test(t) &&
    !SKETCHUP_EDIT_RE.test(t) &&
    !SKETCHUP_ORGANIZE_RE.test(t)
  ) {
    return true
  }
  return false
}

/** Rebuild room floors from wall outlines. A thickness number is part of the create request. */
export function looksLikeSketchUpFloorContourGoal(text: string): boolean {
  const t = text.trim()
  if (!t) return false
  if (/重新解析|再解析|重新识别|重新读图/.test(t)) return false
  return /地面|地坪|楼板/.test(t) && /墙/.test(t) && /轮廓|按墙/.test(t)
}

/**
 * Create/place primitives (cube/wall/door/furniture/room) — must NOT be treated as
 * branch-only incremental edits (branch whitelist lacks create/place tools).
 */
export function looksLikeSketchUpPrimitiveCreate(text: string): boolean {
  const t = text.trim()
  if (!t) return false
  if (SKETCHUP_HARD_REBUILD_RE.test(t)) return false
  // Edits of existing objects win over create heuristics.
  if (
    /左移|右移|上移|下移|前移|后移|旋转|缩放|改名|重命名|换材质|改材质|挪|偏移/i.test(t) &&
    !/(?:创建|建|画|搭).{0,12}(?:立方体|墙|门|窗|房间|楼梯)|放一个|放一张|加一面|加一扇/i.test(t)
  ) {
    return false
  }
  // Explicit tool / cube words — even without「创建」(e.g. 「用 create_box，边长 1000mm」).
  if (/create_box|\bcube\b|立方体|正方体/i.test(t)) return true
  if (/长方体|盒子|\bbox\b/i.test(t) && /创建|建|画|搭|加|用/i.test(t)) return true
  if (/(?:建|加|画|创建|搭).{0,10}(?:一面|一道|一堵)?墙|create_wall/i.test(t)) return true
  if (
    /(?:开|加|装)(?:一扇)?(?:门|窗)|创建(?:门|窗)|create_door|create_window/i.test(t) &&
    !/门把手|把手|门洞|平面图|户型|导入/i.test(t)
  ) {
    return true
  }
  if (/(?:建|加|创建|搭).{0,8}楼梯|create_stairs/i.test(t)) return true
  if (
    /(?:放|放置|摆|加).{0,8}(?:一[张个把台盏件])?.{0,10}(?:床|沙发|桌|椅|柜|马桶|浴缸|灯)/i.test(t)
  ) {
    return true
  }
  if (/(?:建|创建|搭|画|生成).{0,12}(?:房间|空间)|create_rectangular_room/i.test(t)) {
    return true
  }
  if (/(?:房间|空间)/.test(t) && /墙/.test(t) && /(?:门|窗)/.test(t)) {
    return true
  }
  return false
}

/**
 * Small follow-up edits on an existing SketchUp model (move/rotate/material/organize…).
 * These should append branch steps instead of restarting the trunk checklist.
 */
export function looksLikeSketchUpIncrementalEdit(text: string): boolean {
  const t = text.trim()
  if (!t) return false
  if (SKETCHUP_HARD_REBUILD_RE.test(t)) return false
  if (looksLikeSketchUpFloorContourGoal(t)) return false
  if (looksLikeSketchUpPrimitiveCreate(t)) return false

  if (SKETCHUP_EDIT_RE.test(t)) return true
  if (looksLikeSketchUpOrganizeOnly(t)) return true

  // Short tweak-like asks without rebuild / floorplan language.
  if (
    t.length <= 100 &&
    /改|调|移|转|删|换|补|移到|放到/i.test(t) &&
    !/加一面|加一张|加一扇|放一个|创建一个|建一个|画一个/i.test(t) &&
    !/建模|落模|户型|平面图|整套|从头|图纸|dwg|dxf/i.test(t)
  ) {
    return true
  }

  return false
}

/** Prefer a goal that still includes the confirmed modeling path for the planner. */
export function buildSketchUpLongTaskGoal(
  userText: string,
  priorAssistantText?: string | null,
): string {
  const base = userText.trim()
  const prior = priorAssistantText?.trim() ?? ''
  if (!prior) return base
  // Primitive creates must stay clean — embedding a failed prior (often mentioning
  // build_and_execute_rectangular_space) poisons create macros into room_shell.
  if (looksLikeSketchUpPrimitiveCreate(base) || looksLikeSketchUpIncrementalEdit(base)) {
    return base.slice(0, 600)
  }

  const pathBlock =
    prior.match(/[四五六七八][、.．)]\s*[^\n]{0,40}建议的建模路径[\s\S]{0,3000}/)?.[0] ??
    prior.match(/建议的建模路径[\s\S]{0,3000}/)?.[0] ??
    null

  if (!pathBlock) {
    if (base.length >= 200 || !/建模|图纸|户型|sketchup|\bsu\b|门窗|墙体/i.test(prior)) {
      return base.slice(0, 600)
    }
    return `${base.slice(0, 400)}\n\n【前序分析摘要】\n${prior.slice(0, 500)}`
  }

  return `${base.slice(0, 400)}\n\n【已确认的建模路径】\n${pathBlock.slice(0, 700)}`
}
