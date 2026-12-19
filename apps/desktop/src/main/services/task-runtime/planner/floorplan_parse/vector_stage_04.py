from __future__ import annotations

import math
import re
from .constants import *
from .runtime import save_stage_locals, root, REQUESTED_SOURCE, out_md, out_json
from .helpers_01 import rel
from .helpers_01 import cluster_indexes
from .helpers_01 import parse_size_from_text

def run(ctx: dict) -> None:
    base = ctx['base']
    c = ctx['c']
    cad_to_mm = ctx['cad_to_mm']
    ceiling_hits = ctx['ceiling_hits']
    design_notes = ctx['design_notes']
    dt = ctx['dt']
    e = ctx['e']
    ents = ctx['ents']
    furniture_labels = ctx['furniture_labels']
    h = ctx['h']
    hits = ctx['hits']
    i = ctx['i']
    idx = ctx['idx']
    it = ctx['it']
    layer = ctx['layer']
    layers = ctx['layers']
    m = ctx['m']
    n = ctx['n']
    name = ctx['name']
    p = ctx['p']
    placed = ctx['placed']
    pts = ctx['pts']
    raw_to_mm = ctx['raw_to_mm']
    room_ceilings = ctx['room_ceilings']
    room_labels = ctx['room_labels']
    s = ctx['s']
    scale = ctx['scale']
    source_wall_extent = ctx['source_wall_extent']
    spot = ctx['spot']
    spots = ctx['spots']
    t = ctx['t']
    text_items = ctx['text_items']
    to_local = ctx['to_local']
    x = ctx['x']
    y = ctx['y']
    for it in text_items:
        t = it["text"]
        if re.search(r"业主自购|不要做|注意|备注|这个地方", t) or (
            t.startswith("预留") and len(t) > 8
        ):
            lx, ly = to_local(it["x"], it["y"])
            design_notes.append(
                {
                    "text": t,
                    "layer": it["layer"],
                    "x": lx,
                    "y": ly,
                    "raw_x": it["x"],
                    "raw_y": it["y"],
                }
            )
            # Long owner-purchase lists mention 家具 but are notes, not items.
            if re.search(r"业主自购|不要做|这个地方", t):
                continue
        if SKIP_TEXT_RE.search(t):
            continue
        if ROOM_RE.match(t) and "净高" in t:
            continue
        is_furn = bool(FURN_LABEL_RE.search(t)) or bool(re.search(r"^家具$", it["layer"] or ""))
        if not is_furn:
            continue
        # Skip dimension-only strings unless they include a fixture word.
        if SIZE_STAR_RE.fullmatch(t.strip()) or re.fullmatch(r"长\d+.*深\d+.*高\d+", t.strip()):
            if not FURN_LABEL_RE.search(t):
                pass  # still keep — often "水盆外边尺寸500*350"
        size = parse_size_from_text(t)
        name = re.sub(r"\s+", " ", t)
        lx, ly = to_local(it["x"], it["y"])
        furniture_labels.append(
            {
                "name": name,
                "raw_text": t,
                "size": size,
                "layer": it["layer"],
                "x": lx,
                "y": ly,
                "raw_x": it["x"],
                "raw_y": it["y"],
            }
        )
    furn_layer_set = {
        n
        for n, _ in layers.most_common()
        if re.search(r"家具|Furn|洁具|布置", n, re.I)
    }
    footprints = []
    for e in ents:
        layer = str(getattr(e.dxf, "layer", "") or "")
        if layer not in furn_layer_set and not re.search(r"家具", layer):
            continue
        dt = e.dxftype()
        try:
            if dt == "LWPOLYLINE":
                pts = [(float(p[0]), float(p[1])) for p in e.get_points("xy")]
                if len(pts) < 3:
                    continue
                minx, maxx = min(p[0] for p in pts), max(p[0] for p in pts)
                miny, maxy = min(p[1] for p in pts), max(p[1] for p in pts)
                w, d = (maxx - minx) * cad_to_mm, (maxy - miny) * cad_to_mm
                if w < 80 or d < 80 or w > 20000 or d > 15000:
                    continue
                if not bool(e.closed) and len(pts) < 4:
                    continue
                lx0, ly0 = to_local(raw_to_mm(minx), raw_to_mm(miny))
                lx1, ly1 = to_local(raw_to_mm(maxx), raw_to_mm(maxy))
                footprints.append(
                    {
                        "kind": "polyline",
                        "layer": layer,
                        "width_mm": round(abs(lx1 - lx0), 1),
                        "depth_mm": round(abs(ly1 - ly0), 1),
                        "x": round((lx0 + lx1) / 2, 1),
                        "y": round((ly0 + ly1) / 2, 1),
                        "raw_x": raw_to_mm((minx + maxx) / 2),
                        "raw_y": raw_to_mm((miny + maxy) / 2),
                        "closed": bool(e.closed),
                    }
                )
            elif dt == "CIRCLE":
                c = e.dxf.center
                r = raw_to_mm(float(e.dxf.radius))
                if r < 150 or r > 2000:
                    continue
                lx, ly = to_local(raw_to_mm(float(c.x)), raw_to_mm(float(c.y)))
                footprints.append(
                    {
                        "kind": "circle",
                        "layer": layer,
                        "width_mm": round(2 * r * scale, 1),
                        "depth_mm": round(2 * r * scale, 1),
                        "radius_mm": round(r * scale, 1),
                        "x": lx,
                        "y": ly,
                        "raw_x": raw_to_mm(float(c.x)),
                        "raw_y": raw_to_mm(float(c.y)),
                    }
                )
            elif dt == "INSERT":
                name = str(e.dxf.name)
                x, y = raw_to_mm(float(e.dxf.insert.x)), raw_to_mm(float(e.dxf.insert.y))
                # Drop library junk far from the sheet
                if source_wall_extent and (
                    x < source_wall_extent["min_x"] - 5000
                    or x > source_wall_extent["max_x"] + 5000
                    or y < source_wall_extent["min_y"] - 5000
                    or y > source_wall_extent["max_y"] + 5000
                ):
                    continue
                sx = abs(float(getattr(e.dxf, "xscale", 1) or 1))
                sy = abs(float(getattr(e.dxf, "yscale", 1) or 1))
                rot = float(getattr(e.dxf, "rotation", 0) or 0)
                size = None
                m = re.search(r"(\d+(?:\.\d+)?)\s*m", name, re.I)
                if m and re.search(r"bed|床", name, re.I):
                    size = {
                        "width_mm": int(round(float(m.group(1)) * 1000)),
                        "depth_mm": None,
                        "source": "block_name",
                    }
                lx, ly = to_local(x, y)
                footprints.append(
                    {
                        "kind": "insert",
                        "layer": layer,
                        "block_name": name,
                        "width_mm": size["width_mm"] if size else None,
                        "depth_mm": size.get("depth_mm") if size else None,
                        "size": size,
                        "x": lx,
                        "y": ly,
                        "raw_x": x,
                        "raw_y": y,
                        "rotation_deg": round(rot, 1),
                        "scale": [round(sx, 3), round(sy, 3)],
                    }
                )
        except Exception:
            continue
    label_points = [lb for lb in furniture_labels if lb.get("raw_x") is not None]
    unit = cad_to_mm or 1.0
    label_groups = cluster_indexes(
        [{"x": lb["raw_x"], "y": lb["raw_y"]} for lb in label_points], 12000 / unit
    )
    scheme_summaries = []
    for gi, idxs in enumerate(label_groups):
        scheme_summaries.append(
            {
                "scheme_id": f"furniture_scheme_{gi + 1}",
                "label_count": len(idxs),
                "cx": round(sum(label_points[i]["raw_x"] for i in idxs) / len(idxs), 1),
                "cy": round(sum(label_points[i]["raw_y"] for i in idxs) / len(idxs), 1),
            }
        )
    chosen_label_idxs = max(label_groups, key=len) if label_groups else []
    chosen_labels = [label_points[i] for i in chosen_label_idxs] if chosen_label_idxs else furniture_labels
    from .plan_region import plan_region_from_env

    focus = plan_region_from_env("PLAN_FOCUS")
    focus_idx = None
    if focus is not None:
        fx1, fy1, fx2, fy2 = focus
        inside = [
            gi
            for gi, s in enumerate(scheme_summaries)
            if fx1 <= s["cx"] <= fx2 and fy1 <= s["cy"] <= fy2
        ]
        if inside:
            focus_idx = max(inside, key=lambda gi: scheme_summaries[gi]["label_count"])
    if focus_idx is not None:
        chosen_label_idxs = label_groups[focus_idx]
        chosen_labels = [label_points[i] for i in chosen_label_idxs]
    chosen_scheme = None
    if focus_idx is not None:
        chosen_scheme = scheme_summaries[focus_idx]
    elif scheme_summaries:
        chosen_scheme = max(scheme_summaries, key=lambda s: s["label_count"])
    scheme_cx = chosen_scheme["cx"] if chosen_scheme else None
    scheme_cy = chosen_scheme["cy"] if chosen_scheme else None
    if scheme_cx is None and room_ceilings:
        scheme_cx = sum(r["x"] for r in room_ceilings) / len(room_ceilings)
        scheme_cy = sum(r["y"] for r in room_ceilings) / len(room_ceilings)
    def in_scheme(raw_x, raw_y, max_r=18000.0):
        if scheme_cx is None or raw_x is None:
            return True
        return math.hypot(raw_x - scheme_cx, raw_y - scheme_cy) * unit <= max_r
    scheme_footprints = [fp for fp in footprints if in_scheme(fp.get("raw_x"), fp.get("raw_y"))]
    scheme_labels = [lb for lb in chosen_labels if in_scheme(lb.get("raw_x"), lb.get("raw_y"))]
    scheme_room_hits = []
    for h in ceiling_hits:
        if h.get("x") is None or not in_scheme(h.get("x"), h.get("y")):
            continue
        scheme_room_hits.append(h)
    if not scheme_room_hits:
        for h in room_labels:
            if h.get("x") is None or not in_scheme(h.get("x"), h.get("y")):
                continue
            scheme_room_hits.append(
                {"base": h["base"], "ceiling_mm": None, "x": h["x"], "y": h["y"]}
            )
    scheme_rooms = []
    by_scheme_base: dict = {}
    for h in scheme_room_hits:
        by_scheme_base.setdefault(h["base"], []).append(h)
    for base, hits in by_scheme_base.items():
        spots = []
        for h in hits:
            placed = False
            for spot in spots:
                if ((spot["x"] - h["x"]) ** 2 + (spot["y"] - h["y"]) ** 2) ** 0.5 <= 800:
                    spot["count"] += 1
                    placed = True
                    break
            if not placed:
                spots.append(
                    {
                        "ceiling_mm": h.get("ceiling_mm"),
                        "x": h["x"],
                        "y": h["y"],
                        "count": 1,
                    }
                )
        spots.sort(key=lambda s: (-s["y"], s["x"]))
        for idx, spot in enumerate(spots, 1):
            name = base if len(spots) == 1 else f"{base}{idx}"
            scheme_rooms.append(
                {
                    "name": name,
                    "base": base,
                    "ceiling_mm": spot.get("ceiling_mm"),
                    "x": spot["x"],
                    "y": spot["y"],
                }
            )
    save_stage_locals(ctx, locals(), (
        '_',
        'base',
        'by_scheme_base',
        'c',
        'chosen_label_idxs',
        'chosen_labels',
        'chosen_scheme',
        'd',
        'dt',
        'e',
        'footprints',
        'fp',
        'furn_layer_set',
        'gi',
        'h',
        'hits',
        'i',
        'idx',
        'idxs',
        'in_scheme',
        'is_furn',
        'it',
        'label_groups',
        'label_points',
        'layer',
        'lb',
        'lx',
        'lx0',
        'lx1',
        'ly',
        'ly0',
        'ly1',
        'm',
        'maxx',
        'maxy',
        'minx',
        'miny',
        'n',
        'name',
        'p',
        'placed',
        'pts',
        'r',
        'rot',
        'scheme_cx',
        'scheme_cy',
        'scheme_footprints',
        'scheme_labels',
        'scheme_room_hits',
        'scheme_rooms',
        'scheme_summaries',
        'size',
        'spot',
        'spots',
        'sx',
        'sy',
        't',
        'w',
        'x',
        'y',
    ))

