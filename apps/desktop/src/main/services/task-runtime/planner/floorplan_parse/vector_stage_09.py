from __future__ import annotations

from pathlib import Path

from .constants import *
from .runtime import save_stage_locals, root, REQUESTED_SOURCE, out_md, out_json
from .helpers_01 import rel
from .helpers_01 import write_report

def run(ctx: dict) -> None:
    basis = ctx['basis']
    c = ctx['c']
    ceiling_zones = ctx['ceiling_zones']
    correction_results = ctx['correction_results']
    design_notes = ctx['design_notes']
    furniture_items = ctx['furniture_items']
    interp_path = ctx['interp_path']
    issue = ctx['issue']
    it = ctx['it']
    item = ctx['item']
    lines = ctx['lines']
    low_walls = ctx['low_walls']
    mep_items = ctx['mep_items']
    mep_present = ctx['mep_present']
    n = ctx['n']
    payload = ctx['payload']
    quality_issues = ctx['quality_issues']
    wall_names = ctx['wall_names']
    wall_overlay_png = ctx['wall_overlay_png']
    walls = ctx['walls']
    where = ctx['where']
    if furniture_items:
        for it in furniture_items[:60]:
            size_bits = []
            if it.get("width_mm"):
                size_bits.append(f"宽{it['width_mm']}")
            if it.get("depth_mm"):
                size_bits.append(f"深{it['depth_mm']}")
            if it.get("height_mm"):
                size_bits.append(f"高{it['height_mm']}")
            size_s = "×".join(size_bits) if size_bits else "尺寸未标注"
            pos = (
                f"({it['x']:.0f}, {it['y']:.0f})"
                if it.get("x") is not None and it.get("y") is not None
                else "位置未知"
            )
            where = it.get("nearest_room") or "房间未判定"
            lines.append(f"- {it['name']} · {size_s} · 位{pos} · 近{where}")
        if len(furniture_items) > 60:
            lines.append(f"- … 另有 {len(furniture_items) - 60} 条，见 floorplan_parse.json")
    else:
        lines.append("- （未识别到家具标注或轮廓；请检查是否有家具图层/文字）")
    if design_notes:
        lines += ["", "## 设计备注", ""]
        for n in design_notes[:20]:
            lines.append(f"- {n['text']}")
    lines += ["", "## 水电 / 暖通", ""]
    lines.append(f"- {mep_present['note']}")
    if mep_present["electrical_layers"]:
        lines.append("- 强电/电气图层：" + ", ".join(mep_present["electrical_layers"]))
    if mep_present["plumbing_layers"]:
        lines.append("- 给排水图层：" + ", ".join(mep_present["plumbing_layers"]))
    if mep_present["hvac_layers"]:
        lines.append("- 暖通图层：" + ", ".join(mep_present["hvac_layers"]))
    if mep_items:
        for it in mep_items[:40]:
            pos = (
                f"({it['x']:.0f}, {it['y']:.0f})"
                if it.get("x") is not None and it.get("y") is not None
                else "位置未知"
            )
            lines.append(
                f"- [{it.get('domain')}] {it.get('name')} · 位{pos} · 近{it.get('nearest_room') or '房间未判定'}"
            )
    lines += ["", "## 吊顶 / 梁 / 矮墙", ""]
    kind_label = {"beam": "梁", "drop_ceiling": "吊顶区域", "room_ceiling": "整间吊顶"}
    basis_label = {
        "ceiling_marks": "按吊顶标注",
        "beam_height_marks": "按梁底标注",
        "correction": "按修正记录",
    }
    for zone in ceiling_zones:
        bottom = f"底标高 {zone['bottom_mm']:.0f}mm" if zone.get("bottom_mm") is not None else "底标高未读到，待确认"
        basis = basis_label.get(zone.get("height_source"), "无标注")
        lines.append(
            f"- {zone['id']} · {kind_label.get(zone['kind'], zone['kind'])} · {zone.get('room') or '房间未判定'} · {bottom}（{basis}）"
        )
    for item in low_walls:
        lines.append(f"- 矮墙 {wall_names.get(item['wall_id'], item['wall_id'])} · 高 {item['height']:.0f}mm（{item.get('text')}）")
    if not ceiling_zones and not low_walls:
        lines.append("- （未读到吊顶、独立梁或矮墙）")
    lines += ["", "## 自检问题", ""]
    severity_label = {"blocker": "阻断", "warning": "待确认", "info": "已自动处理"}
    for issue in sorted(quality_issues, key=lambda item: ("blocker", "warning", "info").index(item["severity"])):
        lines.append(f"- [{severity_label[issue['severity']]}] {issue['message']}")
    if not quality_issues:
        lines.append("- （未发现问题）")
    for result in correction_results:
        lines.append(f"- 修正记录 {result.get('id') or result['op']}：{result['status']}")
    lines += ["", "## 建模覆盖（诚实边界）", ""]
    lines += [
        "- 已尽量一次抽取：墙段、房间、家具名称/尺寸/位置、门图层几何、水电图层与点位",
        "- 仍需后续或人工：房间闭合多边形、门窗在墙上的精确宿主与洞口宽、家具换真模型、水电图专图深化",
        "- 落模墙体以 source_interpretation 为准，并写回 design_model.json",
    ]
    lines += ["", "## 建模前置清单", ""] + [f"- [ ] {c}" for c in CHECKLIST]
    lines += [
        "",
        "## 说明",
        "",
        "本报告是矢量量测初稿。坐标来自图纸图元，门窗、房间和家具对照叠加图（原图底图加识别结果）和 QA 预览核对。",
        "核对并修正之后，确认稿才按 source_interpretation 落墙。",
    ]
    payload["display_counts"] = {
        **(payload.get("display_counts") or {}),
        "furniture_items": {
            "total_count": len(furniture_items),
            "returned_count": min(60, len(furniture_items)),
            "omitted_count": max(0, len(furniture_items) - 60),
            "truncated": len(furniture_items) > 60,
        },
        "design_notes": {
            "total_count": len(design_notes),
            "returned_count": min(20, len(design_notes)),
            "omitted_count": max(0, len(design_notes) - 20),
            "truncated": len(design_notes) > 20,
        },
        "mep_items": {
            "total_count": len(mep_items),
            "returned_count": min(40, len(mep_items)),
            "omitted_count": max(0, len(mep_items) - 40),
            "truncated": len(mep_items) > 40,
        },
    }
    from .building_model_stage import run_building_model_stage

    building = run_building_model_stage(interp_path if isinstance(interp_path, Path) else Path(str(interp_path)))
    payload["building_model_status"] = (building.get("model") or {}).get("modeling_status")
    payload["building_model_version"] = building.get("version")
    payload["sketchup_verified"] = False
    lines += [
        "",
        "## 建模准备",
        "",
        f"- 建筑模型状态：{payload['building_model_status']}",
        "- SketchUp 实机验证：未执行",
        "- 未确认前不落模",
    ]
    write_report(payload, lines)
    if wall_overlay_png:
        print(f"墙体识别叠加图 PNG：{wall_overlay_png}")
    print(f"已写入 {interp_path} walls={len(walls)} furniture={len(furniture_items)} mep={len(mep_items)}")
    raise SystemExit(0)
    save_stage_locals(ctx, locals(), (
        'basis',
        'basis_label',
        'bottom',
        'c',
        'issue',
        'it',
        'item',
        'kind_label',
        'lines',
        'n',
        'pos',
        'result',
        'severity_label',
        'size_bits',
        'size_s',
        'where',
        'zone',
    ))

