# SketchUp 秒级建模 L0–L3 Backlog

与计划 `L0-L3 SketchUp backlog` 对齐的可勾选清单。

## L0 秒级操控面

- [x] L0-1 宏匹配器结构化（意图枚举 / 优先级）
- [x] L0-2 宏：删除选中
- [x] L0-3 宏：缩放选中
- [x] L0-4 宏：复制并偏移
- [x] L0-5 宏：选中改名
- [x] L0-6 宏：选中设图层
- [x] L0-7 分支禁止 import 管线
- [x] L0-8 槽位模板框架
- [x] L0-9/10 启发式槽位编译（宏优先；窄填槽）
- [x] L0-11 气泡标注宏路径

## L1 稳定寻址

- [x] L1-1 MCP `query_entities`
- [x] L1-2 MCP `resolve_entities`
- [x] L1-3 组件内查找（`include_components`）
- [x] L1-4 MCP rename/delete/set_layer/create_group
- [x] L1-5 `__SELECTION__` / `__RESOLVE__` 注入扩展
- [x] L1-6 按名平移宏
- [x] L1-7 规划白名单对齐
- [ ] L1-8 场景索引短 TTL 缓存（后续优化）

## L2 几何公差

- [x] L2-1 变换回执 before/after bbox（SuBridge）
- [x] L2-2 `measure_clearance`
- [x] L2-3 `validateGeomEvidence`
- [x] L2-4 位移 ≤1mm 门控
- [x] L2-5 净距门控（measure_clearance）
- [x] L2-6 反射摘要区分几何通过
- [ ] L2-7 adapter digest 强制只引用几何回执（持续打磨）
- [x] L2-8 几何门控单测

## L3 图纸精度

- [x] L3-1 import_id 贯穿（模板 + repair 补全）
- [x] L3-2 repair / review 白名单
- [x] L3-3 矢量源 requested_mode=standard + quality_flags
- [x] L3-4 review_import_stages 最小校验步
- [ ] L3-5 与家具贴墙同一公差规则（依赖更多模板）
- [x] L3-6 Skill 快路径同步（见 `skills/sketchup/SKILL.md`）
