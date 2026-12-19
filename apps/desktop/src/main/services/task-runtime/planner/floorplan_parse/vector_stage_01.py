from __future__ import annotations

import math
import re
import shutil
import subprocess
import tempfile
from collections import Counter, defaultdict
from pathlib import Path
from .constants import *
from .runtime import save_stage_locals, root, REQUESTED_SOURCE, out_md, out_json
from .helpers_01 import rel
from .helpers_01 import classify_layers
from .helpers_08 import drawing_matches_request
from .helpers_01 import rel

def run(ctx: dict) -> None:
    requested = ctx['requested']
    vectors = ctx['vectors']
    requested = str(globals().get("REQUESTED_SOURCE") or "").strip()
    by_stem: dict[tuple[str, str], list[Path]] = defaultdict(list)
    for candidate in vectors:
        by_stem[(str(candidate.parent), candidate.stem.casefold())].append(candidate)
    if requested:
        matched = [candidate for candidate in vectors if drawing_matches_request(candidate, requested)]
        matched_stems: dict[tuple[str, str], list[Path]] = defaultdict(list)
        for candidate in matched:
            matched_stems[(str(candidate.parent), candidate.stem.casefold())].append(candidate)
        if len(matched_stems) == 1:
            by_stem = matched_stems
        elif len(matched_stems) == 0 and len(by_stem) != 1:
            choices = "\n".join(f"- {rel(p)}" for p in vectors)
            raise SystemExit(
                "ERROR: 消息指定的图纸未在工作区找到："
                + requested
                + "。当前图纸：\n"
                + choices
            )
    if len(by_stem) != 1:
        choices = "\n".join(f"- {rel(p)}" for p in vectors)
        raise SystemExit(
            "ERROR: 找到多个 DWG/DXF，且消息没有唯一指定本次图纸。"
            "请在任务消息中写明要解析的图纸文件名：\n" + choices
        )
    same_drawing = next(iter(by_stem.values()))
    src = max(same_drawing, key=lambda p: (p.stat().st_mtime_ns, p.suffix.lower() == ".dxf"))
    dxf_path = src if src.suffix.lower() == ".dxf" else None
    if dxf_path is None:
        dwg2dxf = shutil.which("dwg2dxf")
        if not dwg2dxf:
            print("ERROR: 找到 DWG 但本机无 dwg2dxf，无法做矢量识别")
            raise SystemExit(3)
        tmpdir = Path(tempfile.mkdtemp(prefix="tm_floorplan_"))
        dxf_path = tmpdir / (src.stem + ".dxf")
        subprocess.run([dwg2dxf, "-o", str(dxf_path), str(src)], check=False)
        if not dxf_path.exists() or dxf_path.stat().st_size < 100:
            print("ERROR: dwg2dxf 转换失败")
            raise SystemExit(4)
    import ezdxf
    doc = ezdxf.readfile(str(dxf_path))
    from .drawing_budget import modelspace_over_budget, write_budget_block

    budget = modelspace_over_budget(doc)
    if budget["over_budget"]:
        layouts = [str(getattr(layout, "name", "") or "") for layout in doc.layouts]
        titles = []
        for entity in doc.modelspace():
            if entity.dxftype() not in {"TEXT", "MTEXT"}:
                continue
            try:
                text = entity.plain_text() if hasattr(entity, "plain_text") else str(entity.dxf.text)
            except Exception:
                continue
            text = re.sub(r"\s+", " ", (text or "").strip())
            if text and re.search(r"平面|车间|库房|图", text):
                titles.append(text)
            if len(titles) >= 20:
                break
        write_budget_block(src, budget, layouts, titles)
        raise SystemExit(0)
    insunits = int(doc.header.get("$INSUNITS", 0) or 0)
    unit_to_mm = {
        1: 25.4,       # inches
        2: 304.8,      # feet
        3: 1609344.0,  # miles
        4: 1.0,        # millimeters
        5: 10.0,       # centimeters
        6: 1000.0,     # meters
        7: 1000000.0,  # kilometers
        8: 0.0000254,  # microinches
        9: 0.0254,     # mils
        10: 914.4,     # yards
        13: 0.001,     # microns
        14: 100.0,     # decimeters
    }
    cad_to_mm = unit_to_mm.get(insunits, 1.0)
    from .cad_entities import collect_cad_entities

    cad_graph = collect_cad_entities(doc)
    ents = list(doc.modelspace()) + list(cad_graph["flattened_entities"])
    from .plan_region import filter_entities_to_region, plan_region_from_env

    plan_region = plan_region_from_env()
    if plan_region:
        ents = filter_entities_to_region(ents, plan_region)
    ctx["plan_region"] = plan_region
    ctx["cad_graph"] = cad_graph
    layers = Counter(str(getattr(e.dxf, "layer", "") or "") for e in ents)
    layer_domains = classify_layers(layers)
    text_items = []
    for e in ents:
        if e.dxftype() not in ("TEXT", "MTEXT"):
            continue
        try:
            s = e.plain_text() if hasattr(e, "plain_text") else str(e.dxf.text)
        except Exception:
            continue
        s = re.sub(r"\s+", " ", (s or "").strip())
        if not s:
            continue
        x = y = None
        try:
            ins = e.dxf.insert if hasattr(e.dxf, "insert") else e.dxf.align_point
            x, y = float(ins.x), float(ins.y)
        except Exception:
            try:
                p = e.dxf.insert
                x, y = float(p[0]), float(p[1])
            except Exception:
                x = y = None
        text_items.append(
            {
                "text": s,
                "x": x * cad_to_mm if x is not None else None,
                "y": y * cad_to_mm if y is not None else None,
                "layer": str(getattr(e.dxf, "layer", "") or ""),
            }
        )
    texts = [t["text"] for t in text_items]
    xs, ys = [], []
    for e in ents:
        try:
            for x, y, *_ in e.vertices():
                xs.append(float(x) * cad_to_mm)
                ys.append(float(y) * cad_to_mm)
        except Exception:
            pass
        try:
            start = e.dxf.start
            end = e.dxf.end
            xs.extend([float(start.x) * cad_to_mm, float(end.x) * cad_to_mm])
            ys.extend([float(start.y) * cad_to_mm, float(end.y) * cad_to_mm])
        except Exception:
            pass
    extent = None
    if xs and ys:
        extent = {
            "min_x": min(xs),
            "min_y": min(ys),
            "max_x": max(xs),
            "max_y": max(ys),
            "width": max(xs) - min(xs),
            "depth": max(ys) - min(ys),
        }
    if insunits == 0 and extent and extent["width"] < 200 and extent["depth"] < 200:
        # Preserve the historic meters-to-mm guess only for explicitly unitless
        # files; declared CAD units always use their header conversion.
        cad_to_mm = 1000.0
        for item in text_items:
            if item["x"] is not None:
                item["x"] *= 1000.0
            if item["y"] is not None:
                item["y"] *= 1000.0
        extent = {key: (value * 1000.0 if key.startswith("min_") or key.startswith("max_") or key in {"width", "depth"} else value) for key, value in extent.items()}
    north_labels = [
        (item["x"], item["y"])
        for item in text_items
        if item.get("x") is not None
        and str(item.get("text", "")).strip().casefold() in {"北", "n", "north"}
    ]
    indexed_lines = []
    for entity in ents:
        if entity.dxftype() != "LINE":
            continue
        try:
            indexed_lines.append(
                (
                    str(getattr(entity.dxf, "layer", "") or ""),
                    (float(entity.dxf.start.x) * cad_to_mm, float(entity.dxf.start.y) * cad_to_mm),
                    (float(entity.dxf.end.x) * cad_to_mm, float(entity.dxf.end.y) * cad_to_mm),
                )
            )
        except Exception:
            continue
    north_candidates = []
    for label_x, label_y in north_labels:
        nearby = [
            line
            for line in indexed_lines
            if min(
                math.hypot(line[1][0] - label_x, line[1][1] - label_y),
                math.hypot(line[2][0] - label_x, line[2][1] - label_y),
            ) <= 2200.0
        ]
        label_candidates = []
        for i, left in enumerate(nearby):
            for right in nearby[i + 1 :]:
                for tip, left_free in ((left[1], left[2]), (left[2], left[1])):
                    for right_tip, right_free in ((right[1], right[2]), (right[2], right[1])):
                        if math.hypot(tip[0] - right_tip[0], tip[1] - right_tip[1]) > 3.0:
                            continue
                        tip_distance = math.hypot(tip[0] - label_x, tip[1] - label_y)
                        if tip_distance > 800.0:
                            continue
                        left_len = math.hypot(left_free[0] - tip[0], left_free[1] - tip[1])
                        right_len = math.hypot(right_free[0] - tip[0], right_free[1] - tip[1])
                        if min(left_len, right_len) < 250.0 or max(left_len, right_len) > 5000.0:
                            continue
                        if max(left_len, right_len) / min(left_len, right_len) > 1.35:
                            continue
                        bx = (left_free[0] + right_free[0]) / 2.0
                        by = (left_free[1] + right_free[1]) / 2.0
                        vx, vy = tip[0] - bx, tip[1] - by
                        length = math.hypot(vx, vy)
                        if length <= 1e-6:
                            continue
                        label_candidates.append((tip_distance, vx / length, vy / length))
        if label_candidates:
            north_candidates.append(min(label_candidates, key=lambda value: value[0])[1:])
    north_vector = None
    north_status = "not_detected"
    north_confidence = 0.0
    if north_candidates:
        reference = north_candidates[0]
        aligned = [
            candidate
            for candidate in north_candidates
            if candidate[0] * reference[0] + candidate[1] * reference[1] >= math.cos(math.radians(12.0))
        ]
        if len(aligned) == len(north_candidates):
            avg_x = sum(candidate[0] for candidate in aligned)
            avg_y = sum(candidate[1] for candidate in aligned)
            avg_length = math.hypot(avg_x, avg_y)
            if avg_length > 1e-6:
                north_vector = [avg_x / avg_length, avg_y / avg_length]
                north_status = "detected"
                north_confidence = min(0.99, 0.75 + 0.08 * (len(aligned) - 1))
        else:
            north_status = "ambiguous"
    ceiling_hits = []
    room_labels = []
    save_stage_locals(ctx, locals(), (
        '_',
        'aligned',
        'avg_length',
        'avg_x',
        'avg_y',
        'bx',
        'by',
        'by_stem',
        'cad_graph',
        'cad_to_mm',
        'candidate',
        'ceiling_hits',
        'choices',
        'doc',
        'dwg2dxf',
        'dxf_path',
        'e',
        'end',
        'entity',
        'ents',
        'extent',
        'i',
        'indexed_lines',
        'ins',
        'insunits',
        'item',
        'key',
        'label_candidates',
        'label_x',
        'label_y',
        'layer_domains',
        'layers',
        'left',
        'left_free',
        'left_len',
        'length',
        'line',
        'matched',
        'matched_stems',
        'nearby',
        'north_candidates',
        'north_confidence',
        'north_labels',
        'north_status',
        'north_vector',
        'p',
        'reference',
        'requested',
        'right',
        'right_free',
        'right_len',
        'right_tip',
        'room_labels',
        's',
        'same_drawing',
        'src',
        'start',
        't',
        'text_items',
        'texts',
        'tip',
        'tip_distance',
        'tmpdir',
        'unit_to_mm',
        'value',
        'vx',
        'vy',
        'x',
        'xs',
        'y',
        'ys',
    ))

