from __future__ import annotations

import math
from collections import Counter
from .constants import *
from .runtime import save_stage_locals, root, REQUESTED_SOURCE, out_md, out_json
from .helpers_01 import rel
from .helpers_01 import rel

def run(ctx: dict) -> None:
    ambiguous_openings = ctx['ambiguous_openings']
    areas = ctx['areas']
    b = ctx['b']
    beam_marks = ctx['beam_marks']
    cad_to_mm = ctx['cad_to_mm']
    ceiling_marks = ctx['ceiling_marks']
    ceiling_zones = ctx['ceiling_zones']
    chosen_scheme = ctx['chosen_scheme']
    correction_results = ctx['correction_results']
    d = ctx['d']
    depth_mm = ctx['depth_mm']
    design_notes = ctx['design_notes']
    domain = ctx['domain']
    door_geoms = ctx['door_geoms']
    door_marks = ctx['door_marks']
    dxf_path = ctx['dxf_path']
    e = ctx['e']
    ents = ctx['ents']
    extent = ctx['extent']
    furniture_items = ctx['furniture_items']
    heights = ctx['heights']
    hinge = ctx['hinge']
    hosted_openings = ctx['hosted_openings']
    i = ctx['i']
    insunits = ctx['insunits']
    interp_path = ctx['interp_path']
    interpretation = ctx['interpretation']
    issue = ctx['issue']
    item = ctx['item']
    k = ctx['k']
    key = ctx['key']
    layer_domains = ctx['layer_domains']
    layers = ctx['layers']
    low_walls = ctx['low_walls']
    mep_items = ctx['mep_items']
    mep_present = ctx['mep_present']
    multi_copy_note = ctx['multi_copy_note']
    n = ctx['n']
    north_candidates = ctx['north_candidates']
    north_confidence = ctx['north_confidence']
    north_labels = ctx['north_labels']
    north_rotation_rad = ctx['north_rotation_rad']
    north_status = ctx['north_status']
    north_vector = ctx['north_vector']
    o = ctx['o']
    parts = ctx['parts']
    plan_layers = ctx['plan_layers']
    quality_issues = ctx['quality_issues']
    room_ceilings = ctx['room_ceilings']
    rooms = ctx['rooms']
    scheme_summaries = ctx['scheme_summaries']
    src = ctx['src']
    t = ctx['t']
    texts = ctx['texts']
    v = ctx['v']
    w = ctx['w']
    wall_cluster_selection = ctx['wall_cluster_selection']
    wall_face_pairing = ctx['wall_face_pairing']
    wall_layers = ctx['wall_layers']
    wall_names = ctx['wall_names']
    wall_overlay_error = ctx['wall_overlay_error']
    wall_overlay_png = ctx['wall_overlay_png']
    wall_overlay_preview = ctx['wall_overlay_preview']
    walls = ctx['walls']
    width_mm = ctx['width_mm']
    win_marks = ctx['win_marks']
    win_openings = ctx['win_openings']
    written_interp = ctx['written_interp']
    from .plan_region import plan_containing, plan_region_from_env

    plan_focus = plan_region_from_env("PLAN_FOCUS")
    plan_candidates = ctx.get("plan_candidates") or []
    chosen_scheme = ctx.get("chosen_scheme") or {}
    furniture_plan = (
        plan_containing(plan_candidates, chosen_scheme["cx"] * cad_to_mm, chosen_scheme["cy"] * cad_to_mm)
        if chosen_scheme.get("cx") is not None
        else None
    )
    registered = ctx.get("scheme_registration") is not None
    for plan in plan_candidates:
        roles = []
        if plan.get("selected"):
            roles.append("walls")
        if plan["id"] == furniture_plan:
            roles.append("furniture_registered_onto_walls" if registered and not plan.get("selected") else "furniture")
        if roles:
            plan["used_for"] = roles
    payload = {
        "source_kind": "vector",
        "parse_level": "vector_geometry",
        "modeling_allowed": interpretation["modeling_allowed"],
        "modeling_status": interpretation.get("modeling_status"),
        "quality_metrics": interpretation.get("quality_metrics"),
        "cad_entity_count": (ctx.get("cad_graph") or {}).get("entity_count"),
        "cad_warnings": (ctx.get("cad_graph") or {}).get("warnings"),
        "needs_vision": False,
        "ambiguous_opening_count": len(ambiguous_openings),
        "source_file": rel(src),
        "dxf_file": str(dxf_path),
        "cad_insunits": insunits,
        "cad_to_mm_factor": cad_to_mm,
        "entity_count": len(ents),
        "layer_count": len(layers),
        "layers": [{"name": k, "count": v} for k, v in layers.most_common()],
        "layer_domains": layer_domains,
        "wall_layers": wall_layers,
        "plan_version_layers": plan_layers,
        "display_counts": {
            "layers": {"total_count": len(layers), "returned_count": min(40, len(layers)), "omitted_count": max(0, len(layers) - 40), "truncated": len(layers) > 40},
            "wall_layers": {"total_count": len(wall_layers), "returned_count": min(12, len(wall_layers)), "omitted_count": max(0, len(wall_layers) - 12), "truncated": len(wall_layers) > 12},
            "plan_version_layers": {"total_count": len(plan_layers), "returned_count": min(12, len(plan_layers)), "omitted_count": max(0, len(plan_layers) - 12), "truncated": len(plan_layers) > 12},
            "area_texts": {"total_count": len(areas), "returned_count": min(12, len(areas)), "omitted_count": max(0, len(areas) - 12), "truncated": len(areas) > 12},
        },
        "extent": extent,
        "wall_cluster_selection": wall_cluster_selection,
        "plan_candidates": ctx.get("plan_candidates") or [],
        "plan_region": ",".join(str(value) for value in ctx["plan_region"]) if ctx.get("plan_region") else None,
        "plan_focus": ",".join(str(value) for value in plan_focus) if plan_focus else None,
        "north_arrow": {
            "status": north_status,
            "confidence": north_confidence,
            "source_north_vector": north_vector,
            "rotation_degrees": round(math.degrees(north_rotation_rad), 3),
            "label_count": len(north_labels),
            "matched_arrow_count": len(north_candidates),
        },
        "wall_segment_count": len(walls),
        "wall_overlay_preview": wall_overlay_preview,
        "wall_overlay_png": wall_overlay_png,
        "wall_overlay_preview_error": wall_overlay_error,
        "source_interpretation_path": str(written_interp),
        "source_interpretation_locked": written_interp != interp_path,
        "room_texts": rooms,
        "room_ceilings": room_ceilings,
        "height_texts": heights,
        "area_texts": areas,
        "door_heights": door_marks,
        "beam_heights": beam_marks,
        "window_openings": win_openings,
        "window_marks_raw_count": len(win_marks),
        "door_geometry": door_geoms,
        "furniture_items": furniture_items,
        "furniture_item_count": len(furniture_items),
        "furniture_schemes": scheme_summaries,
        "selected_furniture_scheme": chosen_scheme,
        "design_notes": design_notes,
        "mep_summary": mep_present,
        "mep_items": mep_items,
        "mep_item_count": len(mep_items),
        "sample_texts": texts,
        "checklist": CHECKLIST,
        "quality_notes": [n for n in [multi_copy_note] if n],
        "quality_issues": quality_issues,
        "json_io_errors": interpretation.get("json_io_errors") or [],
        "quality_issue_counts": dict(Counter(issue["severity"] for issue in quality_issues)),
        "corrections_applied": correction_results,
        "ceiling_zones": ceiling_zones,
        "ceiling_marks": ceiling_marks,
        "low_walls": low_walls,
        "modeling_coverage": interpretation["modeling_coverage"],
        "note": "矢量识别含墙段、房间、家具、门几何与水电图层盘点；落模墙体用 source_interpretation，禁止 coarse 6×4 壳。",
    }
    lines = [
        "# 平面图识别报告（矢量）",
        "",
        f"- 源类型：DWG/DXF",
        f"- 源文件：`{payload['source_file']}`",
        f"- 图元数：{len(ents)} · 图层数：{len(layers)}",
        f"- 墙段数：{len(walls)}（已写入 source_interpretation.json）",
        (
            f"- 墙厚：双线墙 {wall_face_pairing['paired_wall_count']} 段，按两条墙线间距取厚度（"
            + "、".join(
                f"{item['thickness']:g}mm×{item['count']}"
                for item in wall_face_pairing["thickness_mm"]
            )
            + f"）；单线墙 {wall_face_pairing['single_line_wall_count']} 段按默认厚度；"
            f"墙端封口线 {wall_face_pairing['dropped_cap_count']} 条已并入墙体；"
            f"门洞两侧墙段连通 {wall_face_pairing.get('bridged_door_gap_count', 0)} 处（门上保留过梁）"
        ),
        (
            f"- 墙体识别叠加图：PNG `{wall_overlay_png}`（红色为识别并将用于落模的墙段，底图为原始 CAD 图元）"
            if wall_overlay_png
            else f"- 墙体识别叠加图：生成失败（{wall_overlay_error or '未知原因'}）"
        ),
        f"- 墙体方案选择：`{wall_cluster_selection}`",
        *[
            f"- 平面候选 {plan['id']}（{plan['position']}）：墙段 {plan['wall_segment_count']}，"
            f"外包 {plan['size_mm'][0]}×{plan['size_mm'][1]} mm"
            f"{'，墙体取自此图' if plan['selected'] else ''}"
            f"{'，与墙体所取平面布局相同' if plan.get('same_layout_as_selected') else ''}"
            f"{'，家具取自此图' if plan.get('used_for') and any('furniture' in r for r in plan['used_for']) else ''}"
            for plan in plan_candidates
        ],
        f"- 指北针：`{north_status}`，源北向={north_vector}，旋转={math.degrees(north_rotation_rad):.3f}°",
        f"- 宿主洞口：{len(hosted_openings)}（投影+方向匹配；歧义 {len(ambiguous_openings)} 条待确认）",
        f"- 家具条目：{len(furniture_items)} · 水电点位：{len(mep_items)}",
        (
            f"- FloorPlanCAD 符号：已标 {(interpretation.get('panoptic_symbols') or {}).get('labeled_count', 0)} / "
            f"{(interpretation.get('panoptic_symbols') or {}).get('primitive_count', 0)} 个图元 · "
            f"实例 {(interpretation.get('panoptic_symbols') or {}).get('thing_instance_count', 0)}"
        ),
        "- 覆盖：墙段 / 房间净高 / 家具 / 宿主洞口 / 门图层几何 / 水电图层盘点",
    ]
    if extent:
        w, d = width_mm, depth_mm
        if w > 1000 and d > 1000:
            lines.append(f"- 外接范围约：{w / 1000:.1f}m × {d / 1000:.1f}m（mm）")
        else:
            lines.append(f"- 外接范围：{w:.1f} × {d:.1f}")
    if multi_copy_note:
        lines += ["", f"> 注意：{multi_copy_note}"]
    if chosen_scheme:
        lines.append(
            f"- 选用家具方案：`{chosen_scheme['scheme_id']}`（标注 {chosen_scheme['label_count']} 条）"
        )
    if plan_layers:
        lines += ["", "## 平面版本图层", ""] + [f"- {n}" for n in plan_layers[:12]]
    if wall_layers:
        lines += ["", "## 墙体相关图层", ""] + [f"- {n}" for n in wall_layers[:12]]
    lines += ["", "## 图层域盘点（含水电预留）", ""]
    for domain in (
        "walls",
        "furniture",
        "doors",
        "windows",
        "electrical",
        "plumbing",
        "hvac",
        "annotation",
        "other",
    ):
        entries = layer_domains.get(domain) or []
        if not entries:
            lines.append(f"- **{domain}**：（无）")
        else:
            names = ", ".join(f"{e['name']}×{e['count']}" for e in entries[:8])
            lines.append(f"- **{domain}**：{names}")
    lines += ["", "## 面积", ""]
    for t in areas[:12]:
        lines.append(f"- {t}")
    if not areas:
        lines.append("- （未读到面积文字）")
    lines += ["", "## 房间净高（同一版图内按位置区分同名房间）", ""]
    for v in sorted(room_ceilings, key=lambda z: z["name"]):
        if v.get("ceiling_mm"):
            lines.append(f"- {v['name']}：室内净高 {v['ceiling_mm']}mm")
        else:
            lines.append(f"- {v['name']}")
    if not room_ceilings:
        lines.append("- （未读到房间净高）")
    lines += ["", "## 门洞 / 梁下", ""]
    seen_dh = set()
    for d in door_marks:
        key = (d.get("nearest_room"), d["mm"])
        if key in seen_dh:
            continue
        seen_dh.add(key)
        where = d["nearest_room"] or "房间未判定"
        lines.append(f"- 门洞高 {d['mm']}mm · 最近房间：{where}")
    seen_bh = set()
    for b in beam_marks:
        key = (b.get("nearest_room"), b["mm"])
        if key in seen_bh:
            continue
        seen_bh.add(key)
        where = b["nearest_room"] or "房间未判定"
        lines.append(f"- 梁下 {b['mm']}mm · 最近房间：{where}")
    if not door_marks and not beam_marks:
        lines.append("- （未读到门洞/梁下）")
    if door_geoms:
        lines.append(f"- 门图层几何段：{len(door_geoms)}（已写入 JSON，供洞口定位参考）")
    def _mm(value: object) -> str:
        return f"{float(value):.0f}" if isinstance(value, (int, float)) else "待确认"

    height_basis = {
        "door_height_marks": "按就近门洞高标注",
        "uniform_door_height_marks": "图中门洞高标注统一",
        "beam_height_marks": "按梁下标注",
    }
    for o in hosted_openings:
        if o["type"] == "opening":
            basis = height_basis.get(o.get("height_source"), "无标注，高度待确认")
            lines.append(
                f"- {o['name']} · {wall_names.get(o['host_wall'], o['host_wall'])} · 宽 {_mm(o.get('width'))}mm · "
                f"梁下 {_mm(o.get('height'))}mm（{basis}）· 梁宽 {_mm(o.get('beam_width'))}mm，洞口上方墙体即为梁"
            )
            continue
        if o["type"] != "door":
            continue
        lines.append(
            f"- 门洞高 {o['name']} · {_mm(o.get('height'))}mm（{height_basis.get(o.get('height_source'), '无标注，高度待确认')}）"
        )
        if o.get("swing_source"):
            hinge = "起点" if o["swing_direction"] == "left" else "终点"
            side = "墙路径左侧" if o["open_side"] == "normal" else "墙路径右侧"
            where = "墙体平面" if o["swing_source"] == "wall_plan" else "家具方案副本"
            lines.append(
                f"- 开门 {o['name']} · {wall_names.get(o['host_wall'], o['host_wall'])} · 铰链在洞口{hinge} · 门扇开向{side}（读自{where}的开启弧线）"
            )
            if o.get("double_leaf"):
                lines.append(f"  - 图上为双扇门（每扇约 {o['drawn_leaf_mm']:.0f}mm），暂按单扇整宽建模")
            elif o.get("drawn_leaf_mm"):
                lines.append(f"  - 图上门扇约 {o['drawn_leaf_mm']:.0f}mm，窄于洞口，按单扇整宽建模")
            if o.get("drawn_leaf_thickness_mm"):
                lines.append(f"  - 图上门扇厚度约 {o['drawn_leaf_thickness_mm']:.0f}mm，门扇统一按 45mm 建模")
        else:
            lines.append(f"- 开门 {o['name']} · {wall_names.get(o['host_wall'], o['host_wall'])} · 图上无开启弧线（可能是推拉门），按默认方向待确认")
    lines += ["", "## 窗洞（上/中/下成组，归属为最近房间名）", ""]
    if win_openings:
        for i, w in enumerate(win_openings, 1):
            where = w.get("nearest_room") or "房间未判定"
            parts = []
            if w.get("sill_mm") is not None:
                parts.append(f"窗下{w['sill_mm']}mm")
            if w.get("center_mm") is not None:
                parts.append(f"窗中{w['center_mm']}mm")
            if w.get("head_mm") is not None:
                parts.append(f"窗上{w['head_mm']}mm")
            lines.append(f"- 窗{i} · 最近房间：{where} · " + " / ".join(parts))
    else:
        lines.append("- （未读到窗上/窗中/窗下成组标注）")
    for o in hosted_openings:
        if o["type"] != "window":
            continue
        basis = "按窗标注" if o.get("height_source") == "window_marks" else "无标注，高度待确认"
        bay = " · 外凸飘窗" if o.get("bay_window") else ""
        lines.append(
            f"- 已开窗 {o['name']} · {wall_names.get(o['host_wall'], o['host_wall'])} · 宽 {_mm(o.get('width'))}mm · "
            f"窗台 {_mm(o.get('sill_height'))}mm · 窗高 {_mm(o.get('height'))}mm（{basis}）{bay}"
        )
    lines.append(
        "- 说明：CAD 标注通常不写「主卧南窗」之类名称，只能按文字插入点靠近的房间名挂靠；请人工核对。"
    )
    lines += ["", "## 家具 / 设备（名称 · 尺寸 · 位置）", ""]
    save_stage_locals(ctx, locals(), (
        'b',
        'basis',
        'bay',
        'd',
        'domain',
        'e',
        'entries',
        'height_basis',
        'hinge',
        'i',
        'issue',
        'item',
        'k',
        'key',
        'lines',
        'n',
        'names',
        'o',
        'parts',
        'payload',
        'seen_bh',
        'seen_dh',
        'side',
        't',
        'v',
        'w',
        'where',
    ))

