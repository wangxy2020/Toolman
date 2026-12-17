# SketchUp MCP / Skill 能力说明（Toolman 现状）

> 生成日期：2026-12-11  
> 范围：Toolman 桌面 Skill（`skills/sketchup`）+ L2 编排 + 内嵌 MCP/SuBridge（`vendor/cad/sketchup`）。  
> 坐标约定：**毫米 (mm)，Z 轴向上**。工具名在桌面侧通常写作 `mcp__sketchup-mcp-server__<tool>`。

---

## 1. 总体架构

```text
用户自然语言
    │
    ├─ 唯一桌面 Skill：skills/sketchup/SKILL.md
    ├─ L2：短口令宏（跳过规划）／按图：解析跳过 LLM → 确认跳过 LLM → 窄修复
    │
    ▼
Python MCP：sketchup-mcp-server（107 个 @mcp.tool；规划白名单约 70 个）
    │
    ▼
SuBridge（Ruby 插件，Unix socket / JSON-RPC）
    │
    ▼
SketchUp 场景 + design_model.json（落模前会写回 richer/normalize 后的墙）
```

| 层级 | 路径 | 作用 |
|------|------|------|
| 上游 MCP/桥 | `vendor/cad/sketchup/` | MCP、SuBridge、design_model、导入管线 |
| 桌面 Skill | `skills/sketchup/SKILL.md` | **Toolman 唯一执行的 Skill**；装桥、按图先识别、确认后落模 |
| Harness Skills（14） | `vendor/cad/sketchup/skills/*` | **Plugin-only**，Claude/Codex 插件用；桌面规划器不加载、不执行 |
| L2 编排 | `apps/desktop/.../task-runtime/` | 宏、确认/解析快路径、窄计划修复、白名单 |

**产品真相（Project Truth）** 以项目目录为准，不以截图为准：

- `design_model.json` — **领域索引与共享元数据**（拓扑、QA、`execution_stages`）。运行时会把已创建的领域文件合成完整模型后再落模  
- `design_architecture.json` / `design_furniture.json` / `design_ceiling.json` / `design_mep.json` / `design_elevations.json` — 有对应内容才创建。房间净高留在索引元数据，不因此创建天花文件。导入会话在 `.toolman/su/import_sessions.json`  
- `scripts/su_phases/source_interpretation.json` — 矢量墙段**候选**（非权威；不得直接当可落模完成）  
- `scripts/su_phases/floorplan_parse_report.md` — 给人确认的清单（不足以单独生成完整室内模型）  
- `design_rules.json` — 净距/偏好  
- `component_library.json` / `assets.lock.json` — 组件元数据  
- `imports/` — 图纸导入证据与清单  
- `snapshots/` — 视觉验收产物  

导入默认是 **best-effort / 非测绘图级**（见 ADR 0003）；矢量源可请求 `standard` 等 `requested_mode`，执行路径仍可能是 coarse，结果带 `quality_flags`。落模时若存在更富的 `source_interpretation`，以该文件墙段为准并规范化后写回 `design_model.json`。

### 按图建模前置：图纸识别（Toolman 桌面约定）

**按图建模时多数情况先识别再落模**（局部修改或已有确认报告时可跳过）。Skill（`skills/sketchup/SKILL.md`）与 L2 规划要求：

1. 源类型：`.dwg`/`.dxf`（矢量优先）、`.pdf`、光栅图（`.png`/`.jpg`/…）、手绘/扫描照片。  
2. 产物：`scripts/su_phases/floorplan_parse_report.md` + `floorplan_parse.json` + `source_interpretation.json`（给人确认 + 落模几何）。  
3. 清单一次尽量抽全：图面版本、面积、朝向、净高、墙厚/图层、门窗、房间分区、**家具名称/尺寸/位置**、门图层几何、**水电/暖通图层与点位（无则标明未发现）**、质量假设。  
4. 矢量：`dwg2dxf` + `ezdxf`（脚本 `floorplan-vector-parse.py`）；光栅/手绘：盘点图片 + OCR（含家具/水电关键词）+ **视觉读图补全**。  
5. `import_source_pipeline` coarse 壳（常见 6×4m）**不是**识别完成证据；用户确认前不要 `execute_project_model`。

---

## 2. 前置条件与连接

1. SketchUp **2021+** 已打开。  
2. **SuBridge** 已安装到 Plugins（设置 → MCP → SketchUp → 安装/更新，或手动拷贝 `su_bridge.rb` + `su_bridge/`）。  
3. 系统设置中 **启用** `sketchup-mcp-server`（默认关闭）；本机需 **uv**。  
4. 连通性：`get_bridge_info` / `get_scene_info`；失败时 `launch_sketchup_bridge`。  
5. 典型 socket：`/tmp/su_bridge.sock`（macOS）。

常见错误：SketchUp 未运行、Bridge 未加载、socket 无监听。

---

## 3. SuBridge 原子操作（Ruby）

`command_dispatcher.rb` 中 `OPERATION_HANDLERS`（可通过 `get_bridge_info.supported_operations` 查询）：

| 分类 | 操作 |
|------|------|
| 创建 | `create_face`, `create_box`, `create_wall`, `create_wall_with_openings`, `create_group`, `create_door`, `create_window`, `create_stairs` |
| 变换 | `move_entity`, `rotate_entity`, `scale_entity`, `copy_entity`（可回 `before_bbox` / `after_bbox`） |
| 结构 | `delete_entity`, `rename_entity`, `explode_group`, `set_layer` |
| 外观 | `set_material`, `apply_material`, `apply_style` |
| 放置 | `place_component`, `place_lighting` |
| 查询 | `query_entities`, `resolve_entities`, `measure_clearance`, `query_model_info`, `get_bridge_info`, `get_scene_info`, `get_selection_info` |
| 视图/导出 | `set_camera_view`, `capture_design`, `cleanup_model`, `save_model`, `save_selected_component`, `export_gltf`, `export_ifc` |

批量：MCP `execute_bridge_operation_batch` → Ruby `execute_operations`（单次 undo 友好）。

**限制：** 默认实体查找以顶层 + Group 递归为主；`include_components=true` 时可进组件定义，但组件内编辑上下文仍有限。无推拉、布尔、推断捕捉等完整 SketchUp 交互面。

---

## 4. MCP 工具清单（按域，约 107 个）

调用名：`mcp__sketchup-mcp-server__<下表名称>`。

### 4.1 桥接与场景

| 工具 | 说明 |
|------|------|
| `launch_sketchup_bridge` | 打开 SketchUp 并等待桥接 |
| `get_bridge_info` | 版本、socket、支持的 operation 列表 |
| `get_scene_info` | 包围盒、实体计数、图层等 |
| `get_selection_info` | 当前选中实体 |
| `query_entities` | 按类型/图层/名称子串查询（可 recursive / include_components） |
| `resolve_entities` | 按名/正则/Outliner 路径解析 entity_ids |
| `measure_clearance` | 两实体 AABB 净距（mm） |
| `execute_bridge_operation_batch` | 批量桥接操作 |
| `cleanup_model` | 清理 AI 生成内容 |
| `save_sketchup_model` | 保存为 .skp |

### 4.2 几何创建（直接写场景）

| 工具 | 说明 |
|------|------|
| `create_face` | 顶点建面 |
| `create_box` | 长方体 |
| `create_wall` | 墙（起终点、高、厚、可选 name） |
| `create_rectangular_room` | 一次四面墙房间壳；可选南墙门 / 北墙窗 |
| `create_door` / `create_window` / `create_stairs` | 门、窗、楼梯 |
| `create_group` | 将已有实体成组 |

### 4.3 变换与材质

| 工具 | 说明 |
|------|------|
| `move_entity` | 平移 delta_x/y/z（mm） |
| `rotate_entity` | 绕中心与轴旋转（度） |
| `scale_entity` | 均匀或 [sx,sy,sz] |
| `copy_entity` | 复制并偏移 |
| `rename_entity` | 重命名 |
| `delete_entity` | 删除 |
| `set_layer` | 设图层/Tag（不存在则创建） |
| `apply_material` | 材质或颜色 |
| `apply_style` | 样式预设 |
| `place_component` / `place_lighting` | 放置家具/灯具；`.skp` 缺失时按尺寸落下并标记 `fallback_used` |
| `import_project_component_asset` | 把本地 `.skp` 登记进项目库，再次落模时使用该模型 |

### 4.4 项目真相与落模

| 工具 | 说明 |
|------|------|
| `init_design_project` | 初始化项目与空 design_model |
| `get_project_state` | 读项目状态摘要 |
| `set_project_space` | 矩形空间写入 design_model |
| `build_and_execute_rectangular_space` | **推荐**：建空间并一次落模（仅房间壳；不回放整户 CAD 墙） |
| `plan_project_execution` | 由 design_model 生成桥接轨迹 |
| `execute_project_model` | 将 design_model 执行到 SketchUp |
| `validate_design_project` / `validate_project_layout` | 项目与布局校验 |
| `refresh_project_asset_lock` | 刷新 assets.lock |
| `organize_project_entities` | Outliner 按类型整理（通常 ≤2 级，最多 3；不改叶子名） |
| `list_project_components` | 列出项目组件引用 |

### 4.5 CAD / 平面图导入与修复

| 工具 | 说明 |
|------|------|
| `register_import_source` | 登记源文件 |
| `prepare_import_source` | 登记+预处理 |
| `extract_floorplan_source` | 提取 raw_extraction（**需 import_id**） |
| `generate_source_interpretation` | 生成 interpretation |
| `import_source_pipeline` | **一键**：prepare→extract→interpret→写入 design_model |
| `import_floorplan_to_model` | 平面图写入 design_model |
| `get_import_summary` / `list_import_sessions` | 导入会话摘要 |
| `review_import_stages` | 阶段复查（**需 import_id**） |
| `validate_import_source_constraints` | 源约束校验 |
| `review_model_against_import_source` | 模型 vs 源证据 |
| `rescale_imported_model` | 按更好尺寸重缩放 |
| `normalize_imported_wall_alignment` | 墙对齐 |
| `repair_imported_corner_notch` | 补缺口 |
| `review_imported_boundary_coverage` / `repair_imported_boundary_coverage` | 边界覆盖 |
| `review_imported_wall_space_consistency` | 墙与空间一致性 |
| `repair_imported_shell_overreach` | 外壳越界修剪 |
| `repair_imported_region` | 区域修补 |
| `record_import_correction` / `record_import_stage_timing` | 记录修正证据与耗时（不直接改真相） |
| `merge_sheet_into_design_model` | 把家具/天花/水电候选合并进 design_model，不覆盖已有墙 |
| `apply_design_model_correction` | 结构化修改 design_model 并刷新预览 |

**注意：** `extract_*` / `review_import_stages` 缺 `import_id` 会校验失败；分支微调禁止再走导入管线。

### 4.6 组件库与语义放置

| 工具 | 说明 |
|------|------|
| `search_local_library` / `list_local_library_categories` | 本地库 |
| `search_components` / `get_component_manifest` | 注册表检索 |
| `register_project_component` / `import_project_component_asset` | 登记/导入 .skp |
| `register_selected_component` | 从选中登记 |
| `add_component_instance` | 绝对坐标实例写入真相 |
| `add_component_instance_semantic` | 语义：居中/贴墙等 |
| `add_component_instance_relative` | 相对另一组件 |
| `execute_component_instance` | 推到 SketchUp |

### 4.7 卫生间垂直切片

| 工具 | 说明 |
|------|------|
| `plan_bathroom` | 规划（可不连桥） |
| `execute_bathroom_plan` | 规划并执行 |

### 4.8 设计规则与设计师档案

| 工具 | 说明 |
|------|------|
| `get_design_rules` | 读项目规则 |
| `set_design_clearance` / `set_fixture_dimension` / `set_design_preference` | 写项目规则 |
| `get_designer_profile_status` / `init_designer_profile` | 可复用档案 |
| `set_designer_profile_clearance` | 档案级净距 |
| `set_designer_profile_fixture_dimension` | 档案级洁具尺寸 |
| `set_designer_profile_preference` | 档案级偏好 |

### 4.9 视图、快照、报告、版本

| 工具 | 说明 |
|------|------|
| `set_camera_view` | 相机预设 |
| `capture_design` / `capture_project_snapshot` | 截图与快照 |
| `prepare_render_brief` / `record_render_artifact` | 渲染简报/产物 |
| `record_visual_feedback` / `list_visual_feedback` / `update_visual_feedback_action_status` / `apply_visual_feedback_action` | 视觉反馈闭环 |
| `generate_report` / `generate_project_report` | 报告 |
| `save_project_version` / `list_project_versions` / `compare_project_versions` / `restore_project_version` | 项目版本 |
| `save_version` / `list_versions` | 兼容别名 |

### 4.10 外部模型源

| 工具 | 说明 |
|------|------|
| `search_sketchfab_models` / `get_sketchfab_model` / `download_sketchfab_model` / `search_and_download_sketchfab` | Sketchfab |
| `search_warehouse` / `download_from_warehouse` / `get_warehouse_model_info` | 3D Warehouse（多为 URL/指引） |

---

## 5. Skill 层

### 5.1 Toolman 桌面 Skill

**路径：** `skills/sketchup/SKILL.md`

- 何时启用、如何装 SuBridge、如何排错  
- **强制快路径：** 导入用 pipeline；无图纸优先 `build_and_execute_rectangular_space`；局部修改优先分支宏；禁止 Computer Use；禁止把 skill 名当 toolName  

### 5.2 Harness Runtime Skills（14，插件专用）

路径：`vendor/cad/sketchup/skills/<name>/SKILL.md`  
Toolman 桌面规划器**不加载、不执行**这些文件。桌面只读 `skills/sketchup/SKILL.md`。

| Skill | 用途 |
|-------|------|
| `start-project` | 干净项目工作区启动 |
| `common-operations` | 高频已实现工具用法 |
| `import-floorplan` | DWG/DXF/PDF/图片导入与证据/修复 |
| `semantic-positioning` | 空间/组件相对放置 → 坐标 |
| `geometry-composition` | 占位几何组合 |
| `component-search` | 组件搜索、登记、放置 |
| `bathroom-planning` | 卫生间垂直切片 |
| `design-rules` | 净距与偏好规则 |
| `spatial-validation` | 包含/重叠/净距校验 |
| `styles` | 风格预设映射 |
| `natural-commands` | 中英文口令 → 工具映射指引 |
| `designer-workflow` | 全流程引导（建项→规划→放置→验收） |
| `project-runtime-memory` | 项目级动态记忆 skill |
| `sketchfab-search` | 外部模型检索 |

Skill 是 **流程与约束文档**，不是可执行 toolName。

---

## 6. Toolman L2：宏 / 槽位 / 规划白名单（秒级路径）

### 6.1 已实现分支宏（创建族 + 编辑族）

代码：`branch-edit-macros.ts` + `sketchup-primitive-macros.ts`。命中则 **跳过规划 LLM**，直接调 MCP。  
规划器另有误路由纠偏：`coerceSketchUpMisroutedPlan`（立方体/墙/家具被写成房间壳时强制改回宏）。

| 意图 | 典型口令 | 主要 MCP |
|------|----------|----------|
| organize | 按类型分组整理 | `organize_project_entities` |
| room_shell | 建矩形房间 4×5×3 | `build_and_execute_rectangular_space` → `organize_project_entities`（**隔离**：清 leftover CAD 墙、不 hydrate `source_interpretation`、只落四面壳） |
| room_shell + 门/窗 | 画 5×5m 房间，要有墙、门和窗 | `create_rectangular_room`（门/窗）→ `organize_project_entities` |
| create_box | 立方体 / 长方体 / create_box | `create_box` |
| create_wall | 加一面墙 | `create_wall` |
| create_opening | 开门 / 开窗 / 开洞；南墙等具名墙 | 具名墙：`resolve_entities(living_room_south)`→`create_door`/`create_window`；否则选中墙 + `__SELECTION__` |
| create_stairs | 建楼梯 | `create_stairs` |
| place_furniture | 放一张床 / 沙发 | `search_components`→`place_component` |
| place_lighting | 装吊灯 / 射灯 | `place_lighting` |
| delete | 删除选中 / 按名删除 | `delete_entity` |
| rename | 改名为… | `rename_entity` |
| set_layer | 放到××层 | `set_layer` |
| scale | 放大 1.2 倍 | `scale_entity` |
| copy | 右复制 500mm | `copy_entity` |
| translate | 左移 / 「主卧床左移」 | `resolve_entities`→`move_entity` 或选中平移 |
| rotate | 旋转 45 度 | `rotate_entity` |
| material | 换材质 | `apply_material` |

占位符：`__SELECTION__`（选中）、`__RESOLVE__`（按名解析结果），由执行器注入。

### 6.2 槽位模板

`sketchup-intent-slots.ts`：`translate` / `rotate` / `rename` / `set_layer` / `organize` / `scale` / `delete` / `copy`。宏未命中时可用启发式填槽再编译为工具步骤。

### 6.3 分支规划白名单（非宏时）

允许微调 + 创建原语见 `SKETCHUP_BRANCH_PHASE_TOOLS`（含 create_box/wall/door/window、place_component 等）。  
**禁止**分支调用导入/整户重建类：`import_*`、`extract_floorplan_source`、`execute_project_model`、`build_and_execute_*` 等。  
创建口令不再被当成「增量编辑」误进仅编辑白名单（`looksLikeSketchUpPrimitiveCreate`）。

### 6.4 尚未宏化、但 MCP 已具备的能力（举例）

图纸导入、import repair（边界覆盖、外壳越界、`record_import_correction` 等）和语义贴墙已在规划器白名单中，由规划按 Skill 调用，不走秒级宏。卫生间 `plan_bathroom`、Sketchfab 仍依赖规划或手工点工具。

---

## 7. 推荐工作流（与 Skill 一致）

桌面只走 `skills/sketchup/SKILL.md`。`vendor/cad/sketchup/skills/*` 是 Claude/Codex 插件技能，Toolman 规划器不加载、不执行。

1. **确认桥：** `get_bridge_info`（最多一次）。  
2. **有图纸：** 先识别并写 `floorplan_parse_report.md`（矢量几何或视觉读图）。用户确认前禁止 `execute_project_model` / 矩形房间壳。确认后才 `import_floorplan_to_model` 或 `execute_project_model`，且落模在 `organize_project_entities` 之前。  
3. **无图纸矩形房间：** 短口令宏或 `build_and_execute_rectangular_space`。句子里有平面图/户型/图纸时不要走房间宏。  
4. **局部改：** 短口令宏；否则 `get_selection_info` / `resolve_entities` → move/rename/…；多步用 batch。  
5. **验收：** `get_scene_info`；变换应有 bbox 回执；整理看 organize JSON，勿编造重命名清单。  

---

## 8. 已知边界与诚实说明

| 项 | 现状 |
|----|------|
| 导入精度 | 非 survey-grade；coarse 壳可被 `source_interpretation` 覆盖后落模并写回 design_model |
| 墙体重叠（CAD 类） | 落模前 `normalize_imported_wall_layout`：多版平面只留一套、双线收中线、0-墙体/FH 同墙合并、正交主导去斜线杂讯、共线拼接；厚度上限 400mm |
| 识别报告 | 确认清单 + 墙段路径；无房间多边形、无宿主洞口、无家具坐标 → 不够单独生成完整室内模型 |
| 组件资产 | 常为语义占位；真 .skp 需登记/导入后 `execute_component_instance` |
| 推断/捕捉 | 无 SketchUp 交互式推拉、推理线、布尔；贴墙靠语义放置或自算坐标 |
| 组件内部编辑 | 可查（include_components），完整编辑上下文仍弱 |
| 规划白名单 | 约 70/107；Sketchfab、Warehouse、多数版本/视觉反馈、设计师档案不在桌面规划白名单 |
| 宏覆盖 | 创建族（盒/墙/门窗/梯/家具/灯/房间）+ 编辑族已宏化；导入/repair/语义贴墙等仍靠规划 |
| 完成判定 | Toolman 有工具成功 + organize/几何公差门控；仍非全场景测绘图验收 |
| 计划层 | 解析/确认跳过规划 LLM；`repairSketchUpCadPlan` 只做窄修复。`coerceSketchUp*` 仅单测/兼容导出，不进直播路径 |

更细的产品边界见：`vendor/cad/sketchup/docs/product/capability-map.md`、`docs/adr/0003-import-pipeline.md`。  
L0–L3 开发勾选：`docs/sketchup-l0-l3-backlog.md`。

---

## 9. 源码锚点

| 内容 | 路径 |
|------|------|
| MCP 工具注册 | `vendor/cad/sketchup/mcp_server/mcp_server/server.py` |
| 实体一等封装 | `vendor/cad/sketchup/mcp_server/mcp_server/tools/entity_ops.py` |
| 导入管线 | `.../tools/import_pipeline.py` |
| Outliner 整理 | `.../tools/organize_entities.py` |
| SuBridge | `vendor/cad/sketchup/su_bridge/lib/su_bridge/command_dispatcher.rb` |
| Harness skills | `vendor/cad/sketchup/skills/*/SKILL.md` |
| 桌面 Skill | `skills/sketchup/SKILL.md` |
| 分支宏 | `apps/desktop/src/main/services/task-runtime/branch-edit-macros.ts` |
| 原语宏 | `.../sketchup-primitive-macros.ts` |
| CAD 计划窄修复 | `.../planner/plan-repair-sketchup.ts`（确认门禁、房间勿走 `execute_project_model`） |
| 选中/resolve 注入 | `.../executor/step-context.ts`（`wall_id` / `entity_ids`） |
| 软失败 | `.../soft-tool-failure.ts` |
| SketchUp 域适配 | `.../domains/sketchup-adapter.ts` |
| 槽位 | `.../sketchup-intent-slots.ts` |
| 规划白名单 | `.../planner/planner-tool-utils.ts` |
| 矢量解析脚本 | `.../planner/floorplan-vector-parse.py` |
| 墙几何 QA / 规范化 | `vendor/cad/sketchup/mcp_server/mcp_server/tools/wall_geometry_qa.py`、`wall_layout_normalize.py` |
| 矩形房间隔离 | `.../tools/space_execute.py`（`isolate_rectangular_room_truth`） |
| 拓扑重建 | `.../tools/floorplan_topology.py`（Shapely polygonize；CAD 需 `validated`） |
| 家具净距 QA | `.../tools/furniture_clearance_qa.py`（足迹 + 成对 clearance；可 soft-fail） |
| 视觉 L5 | `.../tools/visual_compare.py` / MCP `compare_floorplan_to_screenshot` |
| 组件执行率 | `.../tools/component_execution_metrics.py` → `metadata.component_execution_metrics` |
| 桌面 playbook | `apps/desktop/.../sketchup-playbooks.ts` |
| CAD 路径 / 打包 | `apps/desktop/src/main/services/cad-mcp-paths.ts` |
| SuBridge 一键安装 | `apps/desktop/src/main/services/sketchup-bridge-install.service.ts` |
| Socket 客户端 | `vendor/cad/sketchup/mcp_server/mcp_server/bridge/socket_bridge.py` |
| 场景↔design_model | `vendor/cad/sketchup/su_bridge/lib/su_bridge/design_model_sync.rb` |
| L1 无 tool 宏直跑 | `apps/desktop/.../agent-generation/sketchup-macro-l1.ts` |
| 长任务附着 | `packages/shared/src/task-runtime/sketchup-long-task.ts` |

---

*本文描述的是仓库当前能力快照，随 MCP/宏扩展会变化；以源码与 `get_bridge_info` 实时列表为准。*
