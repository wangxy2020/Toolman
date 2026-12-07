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

## 工作流（强制快路径）

1. 开始最多 **一次** `get_bridge_info` / `get_scene_info` 确认连接。
2. 坐标：**毫米 (mm)，Z 轴向上**。
3. **默认首选（有项目目录时）**  
   `build_and_execute_rectangular_space(project_path, width, depth, height, …)`  
   → 自动确保 `design_model.json`、写入 space、`execute_project_model` 一次落模。
4. **无项目目录时**  
   `create_rectangular_room(...)`（批量四面墙）。
5. **复杂户型**  
   `init_design_project` → 写入 spaces/walls/openings → `execute_project_model`。  
   卫生间可用 `plan_bathroom` → `execute_bathroom_plan`。
6. **局部修改**才用单次 `create_wall` / `create_door` / `move_entity`。  
   多条局部操作优先 `execute_bridge_operation_batch`。
7. 全部完成后再验收 **一次** `get_scene_info`。

## 常用工具

- `build_and_execute_rectangular_space` — design_model 编译落模（优先）
- `create_rectangular_room` — 无项目时的批量房间壳
- `init_design_project` / `set_project_space` / `execute_project_model`
- `create_wall(..., name?)` / `create_box(corner_x/y/z, …)`

## 不要做的事

- 不要 Computer Use 点 SketchUp。
- 不要四面墙拆四步、不要逐步查询。
- 不要整屋删建；缺信息时再查询。
- 工具 `Error:` 开头必须改参重试，不可假完成。
