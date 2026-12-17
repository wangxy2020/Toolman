from __future__ import annotations

import re
from .constants import *
from .runtime import save_stage_locals, root, REQUESTED_SOURCE, out_md, out_json
from .helpers_01 import rel
from .helpers_01 import cluster_indexes
from .helpers_03 import cluster_window_marks
from .helpers_01 import nearest_named
from .helpers_08 import parse_marked_mm
from .helpers_01 import select_geometry_wall_layers
from .helpers_01 import select_wall_layer_names

def run(ctx: dict) -> None:
    cad_to_mm = ctx['cad_to_mm']
    ceiling_hits = ctx['ceiling_hits']
    extent = ctx['extent']
    i = ctx['i']
    layers = ctx['layers']
    room_labels = ctx['room_labels']
    s = ctx['s']
    t = ctx['t']
    text_items = ctx['text_items']
    texts = ctx['texts']
    value = ctx['value']
    x = ctx['x']
    y = ctx['y']
    for it in text_items:
        t = it["text"]
        m = ROOM_CEILING_RE.search(t)
        if m:
            base = m.group(1)
            suffix = m.group(2) or ""
            ceiling_hits.append(
                {
                    "base": base,
                    # Preserve CAD「次卧1」when present; else cluster assigns index.
                    "preferred_name": f"{base}{suffix}" if suffix else None,
                    "ceiling_mm": parse_marked_mm(m.group(3), m.group(4)),
                    "x": it["x"],
                    "y": it["y"],
                }
            )
            continue
        m2 = ROOM_BASE_RE.match(t)
        if m2 and it["x"] is not None:
            base = m2.group(1)
            suffix = m2.group(2) or ""
            room_labels.append(
                {
                    "base": base,
                    "preferred_name": f"{base}{suffix}" if suffix else None,
                    "name": f"{base}{suffix}" if suffix else base,
                    "x": it["x"],
                    "y": it["y"],
                    "text": t,
                }
            )
    labeled = [h for h in ceiling_hits if h.get("x") is not None] or [
        h for h in room_labels if h.get("x") is not None
    ]
    plan_groups = cluster_indexes(labeled, 12000) if labeled else []
    primary = max(plan_groups, key=len) if plan_groups else []
    by_base: dict = {}
    for i in primary:
        by_base.setdefault(labeled[i]["base"], []).append(labeled[i])
    room_ceilings = []
    for base, hits in by_base.items():
        spots = []
        for h in hits:
            placed = False
            for spot in spots:
                if ((spot["x"] - h["x"]) ** 2 + (spot["y"] - h["y"]) ** 2) ** 0.5 <= 800:
                    spot["count"] += 1
                    if h.get("preferred_name") and not spot.get("preferred_name"):
                        spot["preferred_name"] = h.get("preferred_name")
                    if h.get("ceiling_mm") and not spot.get("ceiling_mm"):
                        spot["ceiling_mm"] = h.get("ceiling_mm")
                    placed = True
                    break
            if not placed:
                spots.append(
                    {
                        "ceiling_mm": h.get("ceiling_mm"),
                        "preferred_name": h.get("preferred_name"),
                        "x": h["x"],
                        "y": h["y"],
                        "count": 1,
                    }
                )
        spots.sort(key=lambda s: (-s["y"], s["x"]))
        used_names = set()
        for idx, spot in enumerate(spots, 1):
            preferred = spot.get("preferred_name")
            if preferred and preferred not in used_names:
                name = preferred
            elif len(spots) == 1:
                name = base
            else:
                name = f"{base}{idx}"
                while name in used_names:
                    idx += 1
                    name = f"{base}{idx}"
            used_names.add(name)
            room_ceilings.append(
                {
                    "name": name,
                    "base": base,
                    "ceiling_mm": spot.get("ceiling_mm"),
                    "count": spot["count"],
                    "x": spot["x"],
                    "y": spot["y"],
                }
            )
    sheet_ceiling = None
    for it in text_items:
        sheet = SHEET_CEILING_RE.search(it["text"])
        if sheet:
            sheet_ceiling = parse_marked_mm(sheet.group(1), sheet.group(2))
            break
    if sheet_ceiling:
        for room in room_ceilings:
            if not room.get("ceiling_mm"):
                room["ceiling_mm"] = sheet_ceiling
    def nearest_room(x, y, max_dist=8000.0):
        return nearest_named(x, y, room_ceilings, max_dist)
    win_marks = []
    door_marks, beam_marks = [], []
    ceiling_marks, wall_height_marks = [], []
    for it in text_items:
        t = it["text"]
        mw = re.search(r"窗(上|中|下)\s*(\d+(?:\.\d+)?)\s*(mm|m|米)?", t, re.I)
        if mw:
            room, dist = nearest_room(it["x"], it["y"])
            win_marks.append(
                {
                    "kind": mw.group(1),
                    "mm": parse_marked_mm(mw.group(2), mw.group(3)),
                    "x": it["x"],
                    "y": it["y"],
                    "nearest_room": room,
                    "room_dist_mm": dist,
                }
            )
            continue
        mc = CEILING_MARK_RE.search(t)
        if mc:
            room, dist = nearest_room(it["x"], it["y"])
            ceiling_marks.append(
                {
                    "mm": parse_marked_mm(mc.group(2), mc.group(3)),
                    "kind": mc.group(1),
                    "nearest_room": room,
                    "room_dist_mm": dist,
                    "text": t,
                    "x": it["x"],
                    "y": it["y"],
                }
            )
            continue
        mh = WALL_HEIGHT_MARK_RE.search(t)
        if mh:
            wall_height_marks.append(
                {
                    "mm": parse_marked_mm(mh.group(1), mh.group(2)),
                    "text": t,
                    "x": it["x"],
                    "y": it["y"],
                }
            )
            continue
        md = re.search(r"门(?:洞|口)(?:底标高|标高|高)?\s*[:：]?\s*(\d+(?:\.\d+)?)\s*(mm|m|米)?", t, re.I)
        if md:
            room, dist = nearest_room(it["x"], it["y"])
            door_marks.append(
                {
                    "mm": parse_marked_mm(md.group(1), md.group(2)),
                    "nearest_room": room,
                    "room_dist_mm": dist,
                    "text": t,
                    "x": it["x"],
                    "y": it["y"],
                }
            )
            continue
        mb = re.search(
            r"(?:梁下|过梁底标高|梁底标高)\s*(\d+(?:\.\d+)?)\s*(mm|m|米)?",
            t,
            re.I,
        )
        if mb:
            room, dist = nearest_room(it["x"], it["y"])
            beam_marks.append(
                {
                    "mm": parse_marked_mm(mb.group(1), mb.group(2)),
                    "nearest_room": room,
                    "room_dist_mm": dist,
                    "text": t,
                    "x": it["x"],
                    "y": it["y"],
                }
            )
    win_openings = []
    for cluster in cluster_window_marks(win_marks):
        kinds = {c["kind"]: c["mm"] for c in cluster}
        room = next((c["nearest_room"] for c in cluster if c.get("nearest_room")), None)
        cx = sum(c["x"] for c in cluster) / len(cluster)
        cy = sum(c["y"] for c in cluster) / len(cluster)
        win_openings.append(
            {
                "nearest_room": room,
                "sill_mm": kinds.get("下"),
                "center_mm": kinds.get("中"),
                "head_mm": kinds.get("上"),
                "x": round(cx, 1),
                "y": round(cy, 1),
                "parts": kinds,
                "label_points": [[c["x"], c["y"]] for c in cluster],
            }
        )
    areas = sorted({t for t in texts if re.search(r"面积|㎡|m2", t, re.I)})
    rooms = sorted(v["name"] for v in room_ceilings)
    heights = sorted(
        f"{v['name']} 室内净高{v['ceiling_mm']}mm" for v in room_ceilings if v.get("ceiling_mm")
    )
    multi_copy_note = None
    if extent and extent["width"] > 20000:
        multi_copy_note = (
            "图面并排多版平面时，按同一户型的不同家具布置处理：墙体只取一套。"
            "同一版图里同名房间相距超过约 0.8m 会分成次卧1、次卧2；"
            "家具默认取标注最密的一版方案。"
        )
    wall_layers = select_wall_layer_names(layers)
    wall_candidate_source = "layer_name"
    if not wall_layers:
        wall_layers = select_geometry_wall_layers(layers)
        wall_candidate_source = "geometry" if wall_layers else "none"
    plan_layers = [n for n, _ in layers.most_common() if re.search(r"P[123]|平面", n, re.I)]
    wall_layer_set = set(wall_layers)
    def layer_thickness(name):
        m = re.search(r"FH-(\d{2,4})", name or "", re.I)
        return float(m.group(1)) if m else 120.0
    def add_seg(segments, x1, y1, x2, y2, layer):
        x1, y1, x2, y2 = (float(value) * cad_to_mm for value in (x1, y1, x2, y2))
        dx, dy = x2 - x1, y2 - y1
        if (dx * dx + dy * dy) ** 0.5 < 50:
            return
        segments.append(
            {
                "x1": float(x1),
                "y1": float(y1),
                "x2": float(x2),
                "y2": float(y2),
                "layer": layer,
                "thickness": layer_thickness(layer),
            }
        )
    raw_segs = []
    save_stage_locals(ctx, locals(), (
        '_',
        'add_seg',
        'areas',
        'base',
        'beam_marks',
        'by_base',
        'c',
        'ceiling_marks',
        'cluster',
        'cx',
        'cy',
        'dist',
        'door_marks',
        'dx',
        'dy',
        'h',
        'heights',
        'hits',
        'i',
        'idx',
        'it',
        'kinds',
        'labeled',
        'layer_thickness',
        'm',
        'm2',
        'mb',
        'mc',
        'md',
        'mh',
        'multi_copy_note',
        'mw',
        'n',
        'name',
        'nearest_room',
        'placed',
        'plan_groups',
        'plan_layers',
        'preferred',
        'primary',
        'raw_segs',
        'room',
        'room_ceilings',
        'rooms',
        'sheet',
        'sheet_ceiling',
        'spot',
        'spots',
        'suffix',
        't',
        'used_names',
        'v',
        'value',
        'wall_height_marks',
        'wall_candidate_source',
        'wall_layer_set',
        'wall_layers',
        'win_marks',
        'win_openings',
        'x1',
        'x2',
        'y1',
        'y2',
    ))

