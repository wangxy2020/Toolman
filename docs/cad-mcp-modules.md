# CAD MCP 模块合同

Toolman 通过 **stdio MCP + Skill + 宿主 Bridge** 接入 CAD/DCC。智能体与自动化共用同一 tool-loop；**不为每个 CAD 新开运行时**。

## 原则

1. 一软件一 MCP：`{app}-mcp-server`，**默认关闭**。
2. 统一接入合同，**不**统一几何 API。
3. Bridge 在宿主进程内；Toolman 只启动 MCP 子进程（`uv` / `node` 等）。
4. Computer Use 仅兜底，不做建模主路径。

## 常量与目录

| 项 | 位置 |
|----|------|
| App / server id | `packages/shared/src/agent-constants.ts` → `CAD_MCP_*` |
| 设置分类 `cad` | 同上 `MCP_SETTINGS_CATEGORIES`（只列已注册 preset） |
| Skill → MCP | `SKILL_DEFAULT_MCP_SERVER_IDS` |
| Vendor | `vendor/cad/{app}/` |
| 路径解析 | `apps/desktop/src/main/services/cad-mcp-paths.ts` |
| Preset | `apps/desktop/src/main/services/mcp-server-config/defaults.ts` |

## 路线图

| 阶段 | App | Server id |
|------|-----|-----------|
| P1 | SketchUp | `sketchup-mcp-server` |
| P2 | Revit | `revit-mcp-server` |
| P3 | 3ds Max | `3dsmax-mcp-server` |
| P4 | SolidWorks | `solidworks-mcp-server` |

## 新增一个 CAD 的 checklist

1. `vendor/cad/{app}` 放入上游（submodule）含 `mcp_server/` + bridge。
2. `defaults.ts` 复制 SketchUp preset，改 id / 路径 / 入口命令。
3. `MCP_SETTINGS_CATEGORIES.cad.serverIds` 追加该 id。
4. `skills/{app}/SKILL.md` + `SKILL_DEFAULT_MCP_SERVER_IDS` + `BUILTIN_SKILLS`（如需）。
5. i18n：`settings.mcp.servers.descriptions.*` + `settings.mcp.cadBridge.*`（三态）。
6. `OFFICIAL_MCP_PRESET_IDS` / `matchOfficialMcpPresetId` 如需去重。
7. 冒烟：`listTools`；无宿主时错误可读。

**禁止**：改 `tool-loop`、新开 L3 runtime、跨软件统一 `create_*` schema。

## SketchUp（P1）

- Vendor: `vendor/cad/sketchup`（基于 [sketchup-agent-harness](https://github.com/marlinBian/sketchup-agent-harness)，Toolman 侧维护补丁）
- 发行包：`electron-builder` 将 `vendor/cad` 打入 `resources/cad/`（排除 `.venv` / `.git`）。升级 Toolman 即升级内置 MCP 源；**Plugins 里的 SuBridge 需再点一次「安装 / 更新」** 才会刷新。
- MCP: `uv run --directory <mcp_server> sketchup-agent-mcp`（`enabled: false` 默认）
- Bridge: 设置页一键安装 → `su_bridge.rb` + `su_bridge/`；socket 常见 `/tmp/su_bridge.sock`
- Skill: `skills/sketchup/SKILL.md`（技能开关不自动启用全局 MCP）

相关：任务运行时总览见 [agent-task-runtime.md](./agent-task-runtime.md)。
