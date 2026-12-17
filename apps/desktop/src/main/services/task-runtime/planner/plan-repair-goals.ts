import { looksLikeSketchUpFloorContourGoal } from '@toolman/shared'

export function looksLikeExcelAnalysisGoal(goal: string): boolean {
  const text = goal.trim()
  if (!text) return false
  const hasWorkbook = /excel|xlsx|xls|价格表|价表|表格|spreadsheet/i.test(text)
  const hasAnalysis = /统计|汇总|分析|货币|金额|ipc|报告|summary|report|合计|逐/.test(text)
  return hasWorkbook && hasAnalysis
}

export function looksLikeDirectoryListingGoal(goal: string): boolean {
  if (looksLikeExcelAnalysisGoal(goal)) return false
  if (looksLikeSketchUpGoal(goal)) return false
  return /目录|文件夹|文件列表|文件目录|扫描|整理|listing|directory|清单/.test(goal)
    || (/excel|csv|xlsx|表格/.test(goal) && /目录|清单|listing|列表/.test(goal))
}

/** Floorplan / CAD drawing → SketchUp modeling (not a simple cube/room-from-numbers task). */
export function looksLikeSketchUpCadGoal(goal: string): boolean {
  const text = goal.trim()
  if (!text) return false
  const hasSu = /sketchup|\bsu\b|建模|落模|室内/i.test(text)
  const hasCad =
    /平面图|图纸|户型|dwg|dxf|\.pdf|cad|导入|floor\s*plan|净高|门洞|窗口高度|手绘|草图|扫描|\.png|\.jpe?g/i.test(
      text,
    )
  return hasSu && hasCad
}

/** User text only. A pasted parse report must not change what the user just said. */
export function sketchUpUserIntentText(text: string): string {
  return text.split(/【前序分析摘要】|【已确认的建模路径】/)[0].trim()
}

/** User already confirmed the report / asked to落模. */
export function looksLikeExplicitModelConfirm(goal: string): boolean {
  if (looksLikeParsedFurniturePlacementGoal(goal)) return false
  const text = sketchUpUserIntentText(goal)
  return /(?:确认|确定)[^。\n]{0,20}落模|^(?:确认|确定)(?:[，,]\s*进行落模)?(?:\s*$|\s*\n)|进行落模|执行项目模型落模|根据已确认[\s\S]{0,80}(?:落模|固化)|固化项目模型|继续落模/.test(
    text,
  )
}

/** Bare confirmation after a recognition report. Not a request to parse again. */
export function looksLikeSketchUpConfirmUtterance(text: string): boolean {
  const line = sketchUpUserIntentText(text).split('\n')[0]?.trim() ?? ''
  // 「确定」与「确认」同义；漏匹配会掉进 LLM 空转而不调用 execute。
  return /^(确定|确认|确认落模|确认，进行落模|确认后落模|确认后按\s*source_interpretation\s*落模|好的|可以|行|ok|okay|yes)[.!。！]?$/i.test(
    line,
  )
}

/**
 * After import / extract confirmation — continue into SketchUp shell execute.
 * Must not be treated as organize-only.
 */
export function looksLikeSketchUpContinueExecuteGoal(goal: string): boolean {
  const text = goal.trim()
  if (!text) return false
  if (looksLikeParsedFurniturePlacementGoal(text)) return false
  if (looksLikeSketchUpConfirmUtterance(text)) return true
  return /下一阶段|继续落模|继续建模|落模到|围护落模|执行(?:项目)?落模|执行项目模型落模|进行落模|确认[^。\n]{0,20}落模|根据已确认[\s\S]{0,80}(?:落模|固化)|将用户已确认|已确认的图纸|固化项目模型|模型落地|落地操作|固化到场景|执行模型落地|结构化(?:信息)?(?:提取)?(?:和|与|并)?建模|建模的下一步|下一步(?:操作)?.*(?:建模|落模|落地)|准备进行下一阶段|基于现有.*(?:建模|落模|落地)|根据前序.*(?:落模|落地|建模)|根据.*(?:识别|解析|矢量).*报告.*建模|确认分区.*建模|按解析.*(?:数据|结果)?.*建模|按(?:已有)?(?:解析|识别)结果|确认.*P\s*\d+.*建模|P\s*\d+.*(?:开始)?建模|根据解析结果|导入.*(?:组织|执行).*模型|组织实体并执行|执行(?:最终)?模型构建/i.test(
    text,
  )
}

/**
 * First modeling gate: recognize the floorplan and extract precise, confirmable data.
 * Coarse `import_source_pipeline` shells do **not** satisfy this intent.
 */
export function looksLikeSketchUpFloorplanParseGoal(goal: string): boolean {
  const text = sketchUpUserIntentText(goal)
  if (!text) return false
  if (looksLikeSketchUpConfirmUtterance(text)) return false
  const hasSource =
    /平面图|图纸|户型|dwg|dxf|\.pdf|cad|floor\s*plan|手绘|草图|扫描|图片|\.png|\.jpe?g|\.webp|\.tiff?/i.test(
      text,
    )
  const hasParse =
    /解析|识别|提取|读懂|分析|核对|盘点|生成.*(?:可建模|结构化).*信息|可用于建模的信息|设计参数/i.test(
      text,
    )
  return hasSource && hasParse
}

/** Place furniture that a previous parse already wrote into the design files. */
export function looksLikeParsedFurniturePlacementGoal(goal: string): boolean {
  const text = sketchUpUserIntentText(goal)
  if (!text) return false
  if (/重新解析|再解析|重新识别|重新读图/.test(text)) return false
  const wantsFurniture = /家具/.test(text) && /布置|摆放|放置|落位|落模|建模/.test(text)
  const fromParsed =
    /已解析|之前解析|之间解析|解析出来|解析的数据|解析数据|解析结果|已有解析|前序解析/.test(text)
  return wantsFurniture && fromParsed
}

/** The user already asked this long task to model the drawing. */
export function looksLikeSketchUpFloorplanModelGoal(goal: string): boolean {
  const text = sketchUpUserIntentText(goal)
  if (!text || looksLikeSketchUpFloorplanParseOnlyGoal(text)) return false
  if (looksLikeSketchUpContinueExecuteGoal(text) || looksLikeExplicitModelConfirm(text)) return true
  return /平面图|户型|图纸|dwg|dxf|cad|floor\s*plan/i.test(text) && /建模|落模|落地/.test(text)
}

/** Parse/extract only — stop for user confirmation; do not treat落模 as in-scope yet. */
export function looksLikeSketchUpFloorplanParseOnlyGoal(goal: string): boolean {
  if (looksLikeParsedFurniturePlacementGoal(goal)) return false
  if (!looksLikeSketchUpFloorplanParseGoal(goal)) return false
  // User already confirmed / asked to model — never treat as parse-only gate.
  if (looksLikeSketchUpContinueExecuteGoal(goal)) return false
  if (
    /落模|execute_project_model|写入(?:到)?SketchUp|推到场景|开始施工图级建模|开始建模|整屋建模|按图建模|在SU中建模|在 SketchUp 中建模|确认.*建模|按解析.*建模|P\s*\d+.*建模/i.test(
      goal,
    )
  ) {
    return false
  }
  return true
}

/** Create floors from the existing wall outlines, without rebuilding the shell. */
export function looksLikeWallContourFloorGoal(goal: string): boolean {
  return looksLikeSketchUpFloorContourGoal(sketchUpUserIntentText(goal))
}

export function wallContourFloorThicknessMm(goal: string): number {
  const text = sketchUpUserIntentText(goal)
  const match = text.match(/厚度\s*(\d+(?:\.\d+)?)\s*(?:mm|毫米)?/i)
  const value = match ? Number(match[1]) : 50
  return Number.isFinite(value) && value > 0 ? value : 50
}

/** Any SketchUp / SU modeling long-task goal (CAD, room shell, or interior). */
export function looksLikeSketchUpGoal(goal: string): boolean {
  const text = goal.trim()
  if (!text) return false
  if (looksLikeWallContourFloorGoal(text)) return true
  if (looksLikeSketchUpCadGoal(text)) return true
  if (/sketchup|\bsu\b/i.test(text)) return true
  if (looksLikeSketchUpContinueExecuteGoal(text)) return true
  if (looksLikeSketchUpFloorplanParseGoal(text)) return true
  return (
    /建模|落模|落地/.test(text) &&
    /室内|房间|客厅|卧室|墙体|户型|图纸|导入|模型|围护|Outliner|design_model|前序分析/i.test(text)
  )
}

/** Furniture / lighting / hardware fit-out after shell. */
export function looksLikeSketchUpInteriorFitOutGoal(goal: string): boolean {
  if (!looksLikeSketchUpGoal(goal)) return false
  return /家具|软装|灯具|五金|沙发|餐桌|床|柜子|橱柜|吊灯|筒灯|furnitur|lighting|fixture/i.test(
    goal,
  )
}
