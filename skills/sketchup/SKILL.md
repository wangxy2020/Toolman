---
name: sketchup
description: 在 SketchUp 中用自然语言做室内/空间建模。需要本机 SketchUp、SuBridge 与 sketchup-mcp-server。
---

# SketchUp

当用户要在 SketchUp 里建房间、墙体、门窗、家具布局或导出场景时使用本技能。

## 前置条件

1. **SketchUp 2021+** 已打开。
2. **SuBridge** 已安装（SketchUp 启动会自动 `SuBridge.start`）：
   - 推荐：设置 → MCP → 设计/CAD → SketchUp → **安装 / 更新 SuBridge**（一键拷到 Plugins）。
   - 或手动复制 `su_bridge.rb` + `su_bridge/` 到 Plugins：  
     - macOS: `~/Library/Application Support/SketchUp <年份>/SketchUp/Plugins/`  
     - Windows: `%APPDATA%\SketchUp\SketchUp <年份>\SketchUp\Plugins\`
   - 正常重启 SketchUp **不必**再手动 `load` / `SuBridge.start`。
   - **改过 bridge 且不重启 SketchUp** 时，才在 Ruby 控制台：  
     `load 'su_bridge/lib/su_bridge.rb'; SuBridge.start`
3. 系统设置中 **单独启用** `sketchup-mcp-server`（默认关闭）。启用本技能只会把该 MCP 加入候选，**不会**自动打开全局开关；本机有 **uv**。

## Bridge 错误（向用户说清楚）

- 宿主机「SketchUp」未运行 → 请先打开 SketchUp。
- Bridge 未加载 → 确认 Plugins 里有 `su_bridge.rb` + `su_bridge/`，扩展已启用，或手动 `SuBridge.start`。
- 传输不可用（通常 `/tmp/su_bridge.sock`）→ Bridge 未监听，重启 SketchUp 或重新 `SuBridge.start`。

## 总原则：按图建模前要先有可靠识别（多数情况的第一步）

按图建模时，**多数情况下第一步是读懂图纸并产出可确认的结构化信息**；若用户已在做局部修改、或已有确认过的识别报告/design_model，则不必重新解析。  
不要把「识别」当成所有 SketchUp 任务的固定第一步（例如直接画立方体/改家具就跳过）。

`import_source_pipeline` 的 coarse 结果（常见 6×4m / 无门窗）**不等于**识别完成，禁止据此声称已读懂图纸。

源文件可能是：

| 类型 | 扩展名/形态 | 识别手段 |
|------|-------------|----------|
| 矢量 CAD | `.dwg` / `.dxf` | `dwg2dxf`（若需要）+ `ezdxf` 读图层/文字/线 |
| 矢量导出 PDF | `.pdf`（可提取矢量时） | 尽量转/抽矢量；否则当光栅 |
| 光栅 / 扫描件 | `.png` `.jpg` `.jpeg` `.webp` `.tif` `.tiff` `.bmp` | 视觉读图 + OCR（若可用） |
| 手绘平面图 | 拍照/扫描的草图 | 同光栅；标注置信度，缺尺寸要问用户 |

工作区给用户留下的文件：

- `design_model.json` — 专业索引和共享元数据。墙、家具、天花、水电、立面分别在有内容时写入 `design_architecture.json`、`design_furniture.json`、`design_ceiling.json`、`design_mep.json`、`design_elevations.json`。落模和核对会先合成再使用
- `scripts/su_phases/` 里的 QA 图 — 墙体叠加图、design_model 预览、地面吊顶预览、落模截图

识别报告、导入记录和过程数据由流水线放在 `.toolman/su`。没有内容的专业文件不要创建，也不要复制技能到 `.agents` / `.claude`。聊天里只给确认要点。  

用户要什么由你读原话判断，程序不替你判断。用户只要求解析时，解析后调用 `toolman_finish_task(awaiting_confirmation=true)` 等用户确认，不要 `execute_project_model`；用户已经要求按图纸建模时，识别完成后在同一长任务里继续落模（调用落模工具即视为确认）。只做用户这次要求的内容：只要墙、地、门窗时，不加家具、灯具、开关插座、设备、机位图或视频。用户当次明确尺寸和图纸冲突时，以用户尺寸为准，并记录差异。  
`execute_project_model` 会用 `source_interpretation` 覆盖粗壳、收成一套墙，并**写回** `design_model.json`（磁盘真相须与场景一致）。

### 各部分的分工与落模顺序

- **Toolman 解析**：`toolman_floorplan_parse_pipeline` 量测图纸，写 `source_interpretation`，再调用 MCP 导入，生成 `design_model`。一份图纸里有多张平面时，结果的 `plans` 列出每张的 id、位置（左上、右下等）和墙段数：`selected=true` 是墙体所取的那张，`same_layout_as_selected=true` 表示这张的墙与它完全相同（平移副本），`used_for` 是整张解析从这张取了什么（墙 / 家具对齐到同一套墙上）。用户指定按某一张建模时带 `plan`（id 或位置）：布局相同的平面仍按整张图纸解析，墙线用最干净的一份，家具取自指定平面；布局不同的平面只解析这一张。`plan_only=true` 强制只用这张自己的线条。之后省略 `plan` 会沿用上次的指定，`plan=全部` 恢复自动。
- **SketchUp MCP（sketchup-mcp-server）**：管理 `design_model` 这份项目真相。导入、复核、校验、修复类工具读写它；`execute_project_model` 把它写进 SketchUp；`verify_scene_against_design_model` 把场景和它对账。
- **SuBridge**：SketchUp 里的插件，真正执行建墙、开洞、拉面。
- **落模顺序**：墙和门窗（`execute_project_model`）→ 地面（`toolman_wall_contour_floors`）→ 天花（`toolman_ceiling_zones`）→ 分组 → 核对。`toolman_floorplan_model_pipeline` 一次按这个顺序做完。地面和天花沿场景里的墙面生成，墙没建之前不要先建它们。地面在门洞和落地洞口处延伸到墙中心线，与相邻房间在此分界；天花全程沿墙内表面。分组时厨房、卫生间的天花归 `04_设备洁具`。
- `review_import_stages`、`validate_import_source_constraints` 是给你参考的报告，不是门槛。差异影响建模就修，不影响就继续落模，并把差异写进总结。
- 不要用 bash 直接改写 `design_*.json`；修识别用 `toolman_correct_interpretation`，改单个对象用 `apply_design_model_correction`。

### 必须从图纸提取的内容（建模前置清单）

报告至少覆盖下列项（没有就写「未识别 / 需确认」）：

1. **图面构成**  
   - 几张平面并排？是否同一户型的多版本（如 P1 条件图 / P2 布置 / P3 深化）？  
   - 以哪一张作为墙体骨架、哪一张作为家具定位？  
2. **尺度与朝向**  
   - 面积标注（如 75.83㎡）  
   - 外接轮廓约宽×深（m）  
   - 北向 / 坐标约定（建议北向 +Y）  
   - 室内净高（原文，如 2500mm；禁止默认当成 2800）  
3. **墙体**  
   - 墙厚（如 225 / 275 及图层名 FH-…）  
   - 轴线/外轮廓是否闭合；凹口、阳台、飘窗  
4. **门窗洞口**  
   - 门洞高、窗上/中/下、梁下净高；门套/门槛图层  
5. **房间分区**  
   - 主卧 / 次卧 / 餐厅 / 厨房 / 卫生间等名称与大致相对位置  
   - 同一版图里两个「次卧」或两个「卫生间」必须分成次卧1、次卧2（按坐标，北向/上方为 1），禁止按名字合并  
   - 并排的多版平面是同一户型的家具方案，不是多套房；墙体只取一套，家具按用户指定的那一版  
   - 多层：按图签或大空白把各层平面拆开，层高叠到对应 Z，不要把二层墙也落在 z=0 
6. **家具与设备（若图上有）**  
   - 名称、外形尺寸、大致位置（从图纸文字 + 家具图层轮廓/图块抽取）  
   - 多版布置时标明选用哪一版  
   - 业主自购 / 工艺备注  
7. **水电 / 暖通（有则全抽，无则盘点「未发现图层」）**  
   - 强电/弱电/给排水/空调等相关图层与点位文字  
   - 另有专图时放入工作区后重新解析  
8. **质量与假设**  
   - 矢量精确 / 视觉估算 / OCR 噪音；哪些尺寸必须人工确认  

### 识别路径（按源类型）

**A. DWG/DXF（优先）**

1. 盘点工作区图纸文件。  
2. 调用量测流水线。脚本量测墙/房间/家具/门几何/水电图层，工作区只留下 QA 图。  
3. 聊天里只给合并后的确认要点（数量、净高、墙厚、待确认项），不要再复述一份落模清单。  

**B. 图片 / 手绘 / 扫描（含 PDF 光栅页）**

1. 盘点工作区图片（及用户附件图）。  
2. **必须真正读图**（多模态看图；可用 OCR 辅助文字），禁止只跑 coarse import 冒充识别。  
3. 按上面清单完成识别，并标明 `source_kind: raster|hand_drawn` 与置信度。工作区仍然只留 QA 图。  
4. 尺寸不清时，在报告里列出待确认问题，而不是猜一个 6×4m 壳。  

**C. 确认之后才建模**

1. （可选）`import_source_pipeline` / prepare→extract→interpretation — 仅作项目登记或粗壳脚手架。  
2. 按确认结果写入/修正 `design_model`（墙厚、净高、洞口、空间、已对齐家具候选），再先落围护。  
3. 用户改位置或删改条目时，用 `apply_design_model_correction`，不要手改整份 JSON 后直接落模。  
4. 另有家具图、天花图、水电图时，解析该图后 `merge_sheet_into_design_model`，再按阶段落模。  
5. 家具按用户确认的版本放置；最后 `get_scene_info` / 分组。  

## 工作流（强制快路径）

1. 开始最多 **一次** `get_bridge_info` / `get_scene_info` 确认连接；桥未通可用 `launch_sketchup_bridge`。  
2. 坐标：**毫米 (mm)，Z 轴向上**。数字参数必须是 **number**，不要传 `"1000mm"` 字符串。  
3. **先按意图选工具（禁止一律房间壳）**  
   - 立方体 / 盒子 / 长方体占位 → **`create_box`**（不是 `build_and_execute_rectangular_space`）  
   - 单面墙 → **`create_wall`**  
   - 门 / 窗 → **`create_door` / `create_window`**（需墙 entity id / 选中墙）  
   - 楼梯 → **`create_stairs`**  
   - 床 / 沙发等家具 → **`search_components` → `place_component`**。库里没有 `.skp` 时仍按尺寸落下，回执 `fallback_used` 为 true  
   - 用户给了本地 `.skp` → **`import_project_component_asset`** 登记进项目库，再把对应家具的 `component_ref` 写成登记后的 id，然后重新落模  
   - 灯具 → **`place_lighting`**。灯具模型缺失时同样用尺寸盒落下，并标明 `fallback_used`  
   - 白墙、原木地板或风格 → 写入 `design_model.finishes` 后调用 **`toolman_apply_finishes`**，以上完并回查一致为准  
   - 开关、插座和水电 → **`toolman_place_mep`**。有水电图时用图纸点位；没有时按房间推定，并列入待确认  
   - 效果图 → **`toolman_capture_presentation`**。没有图像模型时交付机位截图，并说明未渲染；不要把截图说成效果图  
   - 游览视频 → **`toolman_export_walkthrough`**，交付 `scripts/su_phases/walkthrough.mp4`
   - **仅当用户明确要整房 / 矩形房间 / 四面墙空壳** → `build_and_execute_rectangular_space` 或 `create_rectangular_room`  
   - **整房且同时要门/窗** → `create_rectangular_room(include_door=true, include_window=true)`（南墙门、北墙窗）；不要拆成「建房再选中墙开门」  
4. **按图建模** → 见上文「总原则：先识别图纸，再建模」。不要把技能名 `sketchup` / `su` 当成工具名。  
   **没有图纸、用户给了房间尺寸和净高** → `toolman_write_brief_model`，再 `toolman_floorplan_model_pipeline`。缺开间、进深或净高时先问，不要猜一套户型。  
5. **复杂户型（已有确认数据）**  
   有 `source_interpretation` 时直接 `execute_project_model`（可缺 `design_model.json`，会建空文件再灌入墙段）。  
   无矢量墙段时：`init_design_project` → 写入 spaces/walls/openings → `execute_project_model`。  
   卫生间可用 `plan_bathroom` → `execute_bathroom_plan`。  
   报告只够墙壳；门窗洞口宽/偏移与家具需另一步或人工，不要宣称「完整室内模型已完成」。  

6. **局部修改（秒级）**  
   - 改已有场景时不需要 `import_*` / `extract_floorplan_source`。  
   - 定位：`resolve_entities`（名称、正则、Outliner 路径）和 `query_entities`（图层、类型）返回每个实体的 `entityID`、包围盒，嵌套在群组里的实体还带 `parent`（所在群组名）。  
   - 编辑工具都按 `entityID` 作用于整个模型，包括嵌套在群组里的实体：`create_group` 在成员共同的父群组里建组（群组里的成员会成为二级群组，成员分属不同群组时报错并列出各自的群组）；`create_group` / `move_into_group` / `set_layer` / `delete_entity` 可以不列 id，改用 `parent_id` + `name_contains` / `layer` / `entity_type` 选中该群组下一层里符合条件的全部实体（如把 01_结构 里的墙建成二级群组 013_墙：`create_group(name="013_墙", parent_id="01_结构", name_contains="墙")`，`parent_id` 填 id 或群组全名都可以；这里的 `parent_id` 是在哪个群组里挑成员，不是新群组放到哪里，群组不能是空的，只给 `parent_id` 不带其它条件会被拒绝，确实要取该群组全部内容时加 `all_contents=true`），结果的 `selected_ids` 是实际选中的；`delete_entity` 返回 `not_deleted`；`query_entities(parent_id=...)` 查看一个群组/组件由什么组成（子群组、面，带材质和面积）；`apply_material` 刷群组时和 SketchUp 油漆桶一样（`nested="keep"`）：群组本身换材质，自带材质的部分（如窗框）保持不变并列在 `nested_kept_materials`，只改其中一部分（如窗户的玻璃）就传那部分的 id，面会两面都刷；`nested="replace"` 重刷里面所有部分（与其它副本共用定义时先变成独立副本，见 `made_unique`，`all_instances=true` 改所有同款副本）；`material_id` 是材质名，模型里已有同名材质（`get_scene_info` 的 `materials`）就原样沿用，没有就按 `color` 新建，`opacity` 小于 1 为半透明，返回的 `material_*` 是实际用上的材质；`move_entity` / `rotate_entity` / `scale_entity` 的位移和中心点都是世界坐标（mm）；`copy_entity` 在原件旁边复制群组/组件；`move_into_group` 把群组/组件移进另一个已有群组（世界位置不变，结果给出新 `entity_ids`）；`explode_group` 炸开群组；添加东西：`search_components` 查组件库（`_match_score` 低于 1 表示只匹配了部分词，不是要找的东西），`place_component` 放置组件，库里没有时用 `create_box`（世界坐标 mm）搭简单部件，两者都可用 `parent_id` 直接放进所属的群组（如门把手放进对应的门）；另有 `rename_entity` / `set_layer`。散的面和边要先 `create_group` 才能复制或移进别的群组。  
   - 多条局部操作可用 `execute_bridge_operation_batch`。  
   - `extract_floorplan_source` / `review_import_stages` **必须**带 `import_id`（先 `import_source_pipeline` 或 register/prepare）。  
7. 全部完成后再验收 **一次** `get_scene_info`（变换类应带回 `before_bbox`/`after_bbox`）。

## 常用工具

- `create_box` / `create_wall` / `create_door` / `create_window` / `create_stairs` — 几何原语  
- `search_components` / `place_component` / `place_lighting` — 家具与灯具  
- `import_source_pipeline` / `import_floorplan_to_model` / `execute_project_model` — 登记/落模（**不能替代识别报告**）  
- `build_and_execute_rectangular_space` — **仅**整房矩形空间  
- `create_rectangular_room` — 无项目时的批量房间壳（可带门/窗）  
- `init_design_project` / `set_project_space` / `execute_project_model`

## 不要做的事

- 不要 Computer Use 点 SketchUp。  
- 不要把技能名 `sketchup` 写成 `toolName`（必须用 `mcp__sketchup-mcp-server__…`）。
- `vendor/cad/sketchup/skills` 的 Harness 技能由桌面加载短摘录。与本文件冲突时以本文件为准。  
- 下一步由你决定。可以用 bash 写脚本做计算或检查，也可以调用量测流水线、建墙、门窗、家具工具。  
- 程序会列出本任务已开始、还没做完的项（“当前状态”）。这些是事实，不是命令。结束时调用 `toolman_finish_task`：`summary` 写给用户的结果；还有未完成项而你判断不需要做时，在 `open_items_reason` 写明原因（会告诉用户）；需要用户先确认时设 `awaiting_confirmation=true`。只是回答问题时直接用文字回复。  
- `toolman_floorplan_model_pipeline` 默认只建墙、门窗、地面、天花并分组核对；用户要水电点位设 `include_mep=true`，要机位图和游览视频设 `include_presentation=true`；用户这次给的尺寸、材质写进 `user_requirements`。  
- 缺口需要定位实体时再查询；查到后再修改，并保留核对结果。  
- 不要在已有墙的场景上零散叠墙。需要重建时用 `toolman_floorplan_model_pipeline` 或 `execute_project_model(clean_before_execute=true)`。缺信息时查询对应实体，不要无目的地逐步扫全场。  
- 不要把 coarse `import_source_pipeline` 当成「已解析图纸」。  
- 不要对图片/手绘跳过读图，直接落模。  
- 工具 `Error:` 开头或 `Floorplan import failed` 必须改参重试，不可假完成。
