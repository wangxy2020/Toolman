from __future__ import annotations

import math
import re
from .constants import *
from .runtime import save_stage_locals, root, REQUESTED_SOURCE, out_md, out_json
from .helpers_01 import rel
from .helpers_09 import dedupe_door_geoms
from .helpers_09 import door_leaf_thickness_pairs
from .helpers_09 import drop_door_leaf_window_spans
from .helpers_08 import door_candidates_from_swings
from .helpers_08 import keep_closed_door_leaves
from .helpers_08 import line_matches_door_swing
from .helpers_01 import nearest_named
from .helpers_03 import register_sheet_copy

def run(ctx: dict) -> None:
    all_wall_segs = ctx['all_wall_segs']
    beam_marks = ctx['beam_marks']
    c = ctx['c']
    cad_to_mm = ctx['cad_to_mm']
    ceiling_marks = ctx['ceiling_marks']
    chosen_scheme = ctx['chosen_scheme']
    d = ctx['d']
    dist = ctx['dist']
    door_marks = ctx['door_marks']
    dt = ctx['dt']
    dx = ctx['dx']
    dy = ctx['dy']
    e = ctx['e']
    ents = ctx['ents']
    extent = ctx['extent']
    fp = ctx['fp']
    i = ctx['i']
    item = ctx['item']
    layer = ctx['layer']
    lb = ctx['lb']
    length = ctx['length']
    lx = ctx['lx']
    lx1 = ctx['lx1']
    ly = ctx['ly']
    ly1 = ctx['ly1']
    name = ctx['name']
    nearest_room = ctx['nearest_room']
    p = ctx['p']
    r = ctx['r']
    raw_segs = ctx['raw_segs']
    raw_to_mm = ctx['raw_to_mm']
    room = ctx['room']
    room_ceilings = ctx['room_ceilings']
    s = ctx['s']
    scale = ctx['scale']
    scheme_cx = ctx['scheme_cx']
    scheme_cy = ctx['scheme_cy']
    scheme_footprints = ctx['scheme_footprints']
    scheme_labels = ctx['scheme_labels']
    scheme_rooms = ctx['scheme_rooms']
    seg = ctx['seg']
    swing_arcs = ctx['swing_arcs']
    t = ctx['t']
    to_local = ctx['to_local']
    w = ctx['w']
    wall_height_marks = ctx['wall_height_marks']
    wall_layer_set = ctx['wall_layer_set']
    walls = ctx['walls']
    win_openings = ctx['win_openings']
    x = ctx['x']
    y = ctx['y']
    if not scheme_rooms and room_ceilings and scheme_cx is not None:
        primary_cx = sum(r["x"] for r in room_ceilings) / len(room_ceilings)
        primary_cy = sum(r["y"] for r in room_ceilings) / len(room_ceilings)
        dx = scheme_cx - primary_cx
        dy = scheme_cy - primary_cy
        for r in room_ceilings:
            scheme_rooms.append(
                {
                    "name": r["name"],
                    "base": r.get("base"),
                    "ceiling_mm": r.get("ceiling_mm"),
                    "x": r["x"] + dx,
                    "y": r["y"] + dy,
                    "mapped_from_primary": True,
                }
            )
    def nearest_scheme_room(x, y, max_dist=8000.0):
        pool = scheme_rooms if scheme_rooms else room_ceilings
        return nearest_named(x, y, pool, max_dist)
    furniture_items = []
    used_fp = set()
    for lb in scheme_labels:
        best_i, best_d = None, None
        for i, fp in enumerate(scheme_footprints):
            if i in used_fp or fp.get("x") is None or lb.get("x") is None:
                continue
            d = math.hypot(fp["x"] - lb["x"], fp["y"] - lb["y"])
            if best_d is None or d < best_d:
                best_i, best_d = i, d
        room, dist = nearest_scheme_room(lb.get("raw_x"), lb.get("raw_y"))
        item = {
            "id": f"furn_{len(furniture_items) + 1:03d}",
            "name": lb["name"],
            "nearest_room": room,
            "room_dist_mm": dist,
            "x": lb.get("x"),
            "y": lb.get("y"),
            "layer": lb.get("layer"),
            "label_size": lb.get("size"),
            "source": "label",
        }
        if best_i is not None and best_d is not None and best_d <= 2500:
            fp = scheme_footprints[best_i]
            used_fp.add(best_i)
            item.update(
                {
                    "x": fp.get("x"),
                    "y": fp.get("y"),
                    "width_mm": (lb.get("size") or {}).get("width_mm") or fp.get("width_mm"),
                    "depth_mm": (lb.get("size") or {}).get("depth_mm") or fp.get("depth_mm"),
                    "height_mm": (lb.get("size") or {}).get("height_mm"),
                    "footprint_kind": fp.get("kind"),
                    "block_name": fp.get("block_name"),
                    "rotation_deg": fp.get("rotation_deg"),
                    "match_dist_mm": round(best_d, 1),
                    "source": "label+footprint",
                }
            )
        else:
            if lb.get("size"):
                item["width_mm"] = lb["size"].get("width_mm")
                item["depth_mm"] = lb["size"].get("depth_mm")
                item["height_mm"] = lb["size"].get("height_mm")
        furniture_items.append(item)
    for i, fp in enumerate(scheme_footprints):
        if i in used_fp:
            continue
        w, d = fp.get("width_mm") or 0, fp.get("depth_mm") or 0
        if fp.get("kind") == "insert":
            bname = str(fp.get("block_name") or "")
            # Skip anonymous anonymous CAD debris (*Uxx / A$C… without size).
            if not fp.get("size") and (
                bname.startswith("*U") or bname.startswith("A$") or not re.search(r"[A-Za-z\u4e00-\u9fff]{2,}", bname)
            ):
                continue
        elif w < 200 or d < 200 or w > 3500 or d > 3500 or (w * d) > 6_000_000:
            continue
        room, dist = nearest_scheme_room(fp.get("raw_x"), fp.get("raw_y"))
        name = fp.get("block_name") or f"未命名家具轮廓 {int(w)}×{int(d)}"
        if fp.get("kind") == "circle":
            name = f"圆形家具 ⌀{int(fp.get('radius_mm') or w)}"
        furniture_items.append(
            {
                "id": f"furn_{len(furniture_items) + 1:03d}",
                "name": name,
                "nearest_room": room,
                "room_dist_mm": dist,
                "x": fp.get("x"),
                "y": fp.get("y"),
                "width_mm": w or None,
                "depth_mm": d or None,
                "footprint_kind": fp.get("kind"),
                "block_name": fp.get("block_name"),
                "rotation_deg": fp.get("rotation_deg"),
                "layer": fp.get("layer"),
                "source": "footprint_only",
            }
        )
    scheme_registration = None
    if chosen_scheme and chosen_scheme.get("cx") is not None:
        plan_seg_ids = {id(seg) for seg in raw_segs}
        plan_ends = {
            (round(seg[kx], 1), round(seg[ky], 1))
            for seg in raw_segs
            for kx, ky in (("x1", "y1"), ("x2", "y2"))
        }
        copy_ends = {
            (round(seg[kx], 1), round(seg[ky], 1))
            for seg in all_wall_segs
            if id(seg) not in plan_seg_ids
            for kx, ky in (("x1", "y1"), ("x2", "y2"))
            if math.hypot(
                seg[kx] - chosen_scheme["cx"] * cad_to_mm, seg[ky] - chosen_scheme["cy"] * cad_to_mm
            )
            <= 18000.0
        }
        scheme_registration = register_sheet_copy(list(plan_ends), list(copy_ends))
    door_line_entities = []
    for e in ents:
        layer = str(getattr(e.dxf, "layer", "") or "")
        try:
            if e.dxftype() == "LINE" and DOOR_LAYER_RE.search(layer):
                door_line_entities.append((e, layer))
            elif e.dxftype() == "INSERT":
                name = str(getattr(e.dxf, "name", "") or "")
                parts = list(e.virtual_entities())
                doorish = bool(DOOR_LAYER_RE.search(layer) or DOOR_BLOCK_RE.search(name))
                if not doorish:
                    doorish = any(
                        part.dxftype() == "ARC"
                        and DOOR_SWING_MIN_RADIUS_MM <= float(part.dxf.radius) * cad_to_mm <= 1300.0
                        for part in parts
                    )
                if not doorish:
                    continue
                for part in parts:
                    if part.dxftype() == "LINE":
                        door_line_entities.append((part, layer or str(getattr(part.dxf, "layer", "") or "")))
        except Exception:
            continue
    door_geoms = []
    for e, layer in door_line_entities:
        try:
            s, t = e.dxf.start, e.dxf.end
            lx1, ly1 = to_local(raw_to_mm(float(s.x)), raw_to_mm(float(s.y)))
            lx2, ly2 = to_local(raw_to_mm(float(t.x)), raw_to_mm(float(t.y)))
            length = round(math.hypot(lx2 - lx1, ly2 - ly1), 1)
            if length < 100:
                continue
            mixed_window_layer = bool(WINDOW_LAYER_RE.search(layer))
            if mixed_window_layer and not line_matches_door_swing(lx1, ly1, lx2, ly2, swing_arcs):
                continue
            room, _dist = nearest_room(raw_to_mm(float(s.x)), raw_to_mm(float(s.y)))
            door_geoms.append(
                {
                    "kind": "line",
                    "layer": layer,
                    "path": [[lx1, ly1, 0.0], [lx2, ly2, 0.0]],
                    "length_mm": length,
                    "nearest_room": room,
                }
            )
        except Exception:
            continue
    for e in ents:
        layer = str(getattr(e.dxf, "layer", "") or "")
        if e.dxftype() != "CIRCLE" or not DOOR_LAYER_RE.search(layer) or WINDOW_LAYER_RE.search(layer):
            continue
        try:
            c = e.dxf.center
            lx, ly = to_local(raw_to_mm(float(c.x)), raw_to_mm(float(c.y)))
            door_geoms.append(
                {
                    "kind": "circle",
                    "layer": layer,
                    "x": lx,
                    "y": ly,
                    "radius_mm": round(float(e.dxf.radius) * scale, 1),
                }
            )
        except Exception:
            continue
    door_leaf_pairs = door_leaf_thickness_pairs(door_geoms)
    door_geoms = keep_closed_door_leaves(door_geoms, swing_arcs, walls)
    door_geoms.extend(door_candidates_from_swings(walls, swing_arcs))
    door_geoms = dedupe_door_geoms(door_geoms)
    window_geoms = []
    for e in ents:
        layer = str(getattr(e.dxf, "layer", "") or "")
        if layer in wall_layer_set:
            continue
        dt = e.dxftype()
        try:
            if dt == "MLINE":
                verts = [to_local(raw_to_mm(float(p[0])), raw_to_mm(float(p[1]))) for p in e.get_locations()]
            elif dt == "LINE" and re.search(r"窗|WINDOW|WIN\b", layer, re.I):
                s, t = e.dxf.start, e.dxf.end
                verts = [
                    to_local(raw_to_mm(float(s.x)), raw_to_mm(float(s.y))),
                    to_local(raw_to_mm(float(t.x)), raw_to_mm(float(t.y))),
                ]
            else:
                continue
        except Exception:
            continue
        if len(verts) < 2:
            continue
        if not all(-1000 <= x <= extent["width"] + 1000 and -1000 <= y <= extent["depth"] + 1000 for x, y in verts):
            continue
        window_geoms.append(
            {
                "kind": dt.lower(),
                "layer": layer,
                "path": [[verts[0][0], verts[0][1], 0.0], [verts[-1][0], verts[-1][1], 0.0]],
                "outline": [[x, y] for x, y in verts],
                "vertex_count": len(verts),
            }
        )
    window_geoms = drop_door_leaf_window_spans(window_geoms, swing_arcs, door_geoms)
    for mark in win_openings + door_marks + beam_marks + ceiling_marks + wall_height_marks:
        mark["x_local"], mark["y_local"] = to_local(mark.get("x"), mark.get("y"))
        mark["label_points_local"] = [
            list(to_local(x, y)) for x, y in (mark.get("label_points") or [[mark.get("x"), mark.get("y")]])
            if x is not None and y is not None
        ]
    leaders = []
    save_stage_locals(ctx, locals(), (
        '_dist',
        'best_d',
        'best_i',
        'bname',
        'c',
        'copy_ends',
        'd',
        'dist',
        'door_geoms',
        'door_leaf_pairs',
        'door_line_entities',
        'doorish',
        'dt',
        'dx',
        'dy',
        'e',
        'fp',
        'furniture_items',
        'i',
        'item',
        'kx',
        'ky',
        'layer',
        'lb',
        'leaders',
        'length',
        'lx',
        'lx1',
        'lx2',
        'ly',
        'ly1',
        'ly2',
        'mark',
        'mixed_window_layer',
        'name',
        'nearest_scheme_room',
        'p',
        'part',
        'parts',
        'plan_ends',
        'plan_seg_ids',
        'pool',
        'primary_cx',
        'primary_cy',
        'r',
        'room',
        's',
        'scheme_registration',
        'seg',
        't',
        'used_fp',
        'verts',
        'w',
        'window_geoms',
        'x',
        'y',
    ))

