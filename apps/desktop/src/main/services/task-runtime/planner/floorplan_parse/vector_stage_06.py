from __future__ import annotations

import re
from .constants import *
from .runtime import save_stage_locals, root, REQUESTED_SOURCE, out_md, out_json
from .helpers_01 import rel
from .helpers_09 import absorb_sliver_walls
from .helpers_09 import align_opening_walls_to_neighbors
from .helpers_09 import refresh_hosted_opening_offsets
from .helpers_03 import anchor_marks_to_leaders
from .helpers_03 import assign_door_heights
from .helpers_09 import assign_door_leaf_thickness
from .helpers_09 import assign_door_swings
from .helpers_04 import assign_wall_height_marks
from .helpers_11 import bridge_door_gaps
from .helpers_05 import build_ceiling_zones
from .helpers_04 import ceiling_loops_from_segments
from .helpers_04 import host_beam_passages
from .helpers_02 import host_openings_from_candidates
from .helpers_03 import drop_windows_covered_by_doors
from .helpers_03 import host_window_spans
from .helpers_08 import iter_drawn_arcs
from .helpers_09 import merge_overlapping_collinear_walls
from .helpers_04 import pair_beam_lines

def run(ctx: dict) -> None:
    a = ctx['a']
    absorbed_sliver_walls = ctx['absorbed_sliver_walls']
    b = ctx['b']
    beam_marks = ctx['beam_marks']
    cad_to_mm = ctx['cad_to_mm']
    ceiling_marks = ctx['ceiling_marks']
    center = ctx['center']
    d = ctx['d']
    dist = ctx['dist']
    door_geoms = ctx['door_geoms']
    door_leaf_pairs = ctx.get('door_leaf_pairs') or []
    door_marks = ctx['door_marks']
    e = ctx['e']
    end_point = ctx['end_point']
    ends = ctx['ends']
    ents = ctx['ents']
    extent = ctx['extent']
    furniture_items = ctx['furniture_items']
    hinge = ctx['hinge']
    it = ctx['it']
    item = ctx['item']
    layer = ctx['layer']
    layer_domains = ctx['layer_domains']
    leaders = ctx['leaders']
    lx = ctx['lx']
    ly = ctx['ly']
    nearest_room = ctx['nearest_room']
    nearest_scheme_room = ctx['nearest_scheme_room']
    p = ctx['p']
    pts = ctx['pts']
    radius = ctx['radius']
    raw_radius = ctx['raw_radius']
    raw_to_mm = ctx['raw_to_mm']
    room = ctx['room']
    room_ceilings = ctx['room_ceilings']
    scale = ctx['scale']
    scheme_registration = ctx['scheme_registration']
    start_point = ctx['start_point']
    sweep = ctx['sweep']
    swing_arcs = ctx['swing_arcs']
    text_items = ctx['text_items']
    to_local = ctx['to_local']
    v = ctx['v']
    verts = ctx['verts']
    wall_face_pairing = ctx['wall_face_pairing']
    wall_height_marks = ctx['wall_height_marks']
    wall_layer_set = ctx['wall_layer_set']
    walls = ctx['walls']
    win_openings = ctx['win_openings']
    window_geoms = ctx['window_geoms']
    x = ctx['x']
    y = ctx['y']
    for e in ents:
        if e.dxftype() != "LEADER":
            continue
        try:
            verts = [to_local(raw_to_mm(float(v[0])), raw_to_mm(float(v[1]))) for v in e.vertices]
        except Exception:
            continue
        if len(verts) >= 2 and all(
            -1500 <= x <= extent["width"] + 1500 and -1500 <= y <= extent["depth"] + 1500 for x, y in verts
        ):
            leaders.append(verts)
    anchor_marks_to_leaders(win_openings + door_marks + beam_marks, leaders)
    if scheme_registration is not None:
        for center, start_point, end_point, raw_radius, sweep in iter_drawn_arcs(ents):
            radius = raw_radius * cad_to_mm
            if not DOOR_SWING_MIN_RADIUS_MM <= radius <= 1300.0 or not 80.0 <= sweep <= 100.0:
                continue
            hinge, *ends = [
                to_local(
                    raw_to_mm(float(p.x)) - scheme_registration[0],
                    raw_to_mm(float(p.y)) - scheme_registration[1],
                )
                for p in (center, start_point, end_point)
            ]
            if -1000 <= hinge[0] <= extent["width"] + 1000 and -1000 <= hinge[1] <= extent["depth"] + 1000:
                swing_arcs.append(
                    {
                        "hinge": hinge,
                        "ends": ends,
                        "radius": round(radius * scale, 1),
                        "source": "furniture_scheme_copy",
                    }
                )
    beam_lines = []
    for e in ents:
        layer = str(getattr(e.dxf, "layer", "") or "")
        if layer in wall_layer_set or not re.search(r"梁|BEAM", layer, re.I):
            continue
        try:
            if e.dxftype() == "LINE":
                pts = [(e.dxf.start.x, e.dxf.start.y), (e.dxf.end.x, e.dxf.end.y)]
                pairs = [(pts[0], pts[1])]
            elif e.dxftype() == "LWPOLYLINE":
                pts = [(p[0], p[1]) for p in e.get_points()]
                if e.closed and len(pts) > 2:
                    pts.append(pts[0])
                pairs = list(zip(pts, pts[1:]))
            else:
                continue
        except Exception:
            continue
        for p, q in pairs:
            a = to_local(raw_to_mm(float(p[0])), raw_to_mm(float(p[1])))
            b = to_local(raw_to_mm(float(q[0])), raw_to_mm(float(q[1])))
            if all(-1000 <= x <= extent["width"] + 1000 and -1000 <= y <= extent["depth"] + 1000 for x, y in (a, b)):
                beam_lines.append((a, b))
    beams = pair_beam_lines(beam_lines)
    ceiling_segments = []
    for e in ents:
        layer = str(getattr(e.dxf, "layer", "") or "")
        if layer in wall_layer_set or not CEILING_LAYER_RE.search(layer):
            continue
        try:
            if e.dxftype() == "LINE":
                raw = [(e.dxf.start.x, e.dxf.start.y), (e.dxf.end.x, e.dxf.end.y)]
            elif e.dxftype() == "LWPOLYLINE":
                raw = [(p[0], p[1]) for p in e.get_points()]
                if e.closed:
                    raw.append(raw[0])
            elif e.dxftype() == "POLYLINE":
                raw = [(v.dxf.location.x, v.dxf.location.y) for v in e.vertices]
                if bool(getattr(e, "is_closed", False)):
                    raw.append(raw[0])
            else:
                continue
        except Exception:
            continue
        points = [to_local(raw_to_mm(float(x)), raw_to_mm(float(y))) for x, y in raw]
        if all(-1000 <= x <= extent["width"] + 1000 and -1000 <= y <= extent["depth"] + 1000 for x, y in points):
            ceiling_segments += [(points[k], points[k + 1], layer) for k in range(len(points) - 1)]
    ceiling_outlines = ceiling_loops_from_segments(ceiling_segments)
    wall_face_pairing["merged_collinear_overlap_count"] = int(
        wall_face_pairing.get("merged_collinear_overlap_count") or 0
    ) + merge_overlapping_collinear_walls(walls)
    absorbed_sliver_walls += absorb_sliver_walls(walls)
    wall_face_pairing["absorbed_sliver_wall_count"] = len(absorbed_sliver_walls)
    wall_face_pairing["bridged_door_gap_count"] = bridge_door_gaps(
        walls,
        door_geoms
        + window_geoms
        + [{"path": beam["path"], "max_gap": PASSAGE_GAP_MAX_MM, "full_gap": True} for beam in beams],
    )
    window_openings = host_window_spans(walls, window_geoms, win_openings)
    hosted_openings = host_openings_from_candidates(
        walls, door_geoms, [] if window_openings else win_openings
    )
    doors = [o for o in hosted_openings if o["type"] == "door"]
    windows = window_openings or [o for o in hosted_openings if o["type"] == "window"]
    hosted_openings = doors + drop_windows_covered_by_doors(windows, doors)
    assign_door_heights(hosted_openings, door_marks)
    hosted_openings += host_beam_passages(walls, beams, beam_marks, hosted_openings)
    aligned_opening_walls = align_opening_walls_to_neighbors(walls, hosted_openings)
    refresh_hosted_opening_offsets(walls, hosted_openings)
    wall_face_pairing["aligned_opening_wall_count"] = len(aligned_opening_walls)
    low_walls = assign_wall_height_marks(walls, wall_height_marks)
    ceiling_zones = build_ceiling_zones(
        beams=beams,
        passages=[o for o in hosted_openings if o.get("source") == "beam_over_wall_gap"],
        ceiling_marks=ceiling_marks,
        beam_marks=beam_marks,
        outlines=ceiling_outlines,
        room_points=[
            {"name": room["name"], "x": to_local(room.get("x"), room.get("y"))[0], "y": to_local(room.get("x"), room.get("y"))[1]}
            for room in room_ceilings
            if room.get("x") is not None
        ],
    )
    wall_face_pairing["beam_count"] = len(beams)
    wall_face_pairing["door_swing_arc_count"] = len(swing_arcs)
    wall_face_pairing["drawn_door_swing_count"] = assign_door_swings(walls, hosted_openings, swing_arcs)
    wall_face_pairing["drawn_door_leaf_thickness_count"] = assign_door_leaf_thickness(
        hosted_openings, door_leaf_pairs, swing_arcs
    )
    mep_items = []
    mep_text_re = re.compile(
        r"^(?:开关|插座|灯位|灯具|配电箱|强电|弱电|地漏|给水点|排水点|冷水|热水|空调内机|空调外机|烟机|新风|面板)"
    )
    for it in text_items:
        if re.search(r"业主自购|家具、家电、软装", it["text"]):
            continue
        domain = None
        if layer_domains["electrical"] and any(
            it["layer"] == d["name"] for d in layer_domains["electrical"]
        ):
            domain = "electrical"
        elif layer_domains["plumbing"] and any(
            it["layer"] == d["name"] for d in layer_domains["plumbing"]
        ):
            domain = "plumbing"
        elif layer_domains["hvac"] and any(it["layer"] == d["name"] for d in layer_domains["hvac"]):
            domain = "hvac"
        elif mep_text_re.search(it["text"]):
            domain = "mep_text"
        if not domain:
            continue
        lx, ly = to_local(it["x"], it["y"])
        room, dist = nearest_scheme_room(it["x"], it["y"])
        mep_items.append(
            {
                "id": f"mep_{len(mep_items) + 1:03d}",
                "domain": domain,
                "name": it["text"],
                "layer": it["layer"],
                "x": lx,
                "y": ly,
                "nearest_room": room,
                "room_dist_mm": dist,
            }
        )
    for e in ents:
        layer = str(getattr(e.dxf, "layer", "") or "")
        domain = None
        if any(layer == d["name"] for d in layer_domains["electrical"]):
            domain = "electrical"
        elif any(layer == d["name"] for d in layer_domains["plumbing"]):
            domain = "plumbing"
        elif any(layer == d["name"] for d in layer_domains["hvac"]):
            domain = "hvac"
        if not domain or e.dxftype() != "INSERT":
            continue
        try:
            x, y = raw_to_mm(float(e.dxf.insert.x)), raw_to_mm(float(e.dxf.insert.y))
            lx, ly = to_local(x, y)
            room, dist = nearest_room(x, y)
            mep_items.append(
                {
                    "id": f"mep_{len(mep_items) + 1:03d}",
                    "domain": domain,
                    "name": str(e.dxf.name),
                    "layer": layer,
                    "x": lx,
                    "y": ly,
                    "nearest_room": room,
                    "room_dist_mm": dist,
                    "kind": "insert",
                }
            )
        except Exception:
            continue
    has_mep_layers = bool(
        layer_domains["electrical"] or layer_domains["plumbing"] or layer_domains["hvac"]
    )
    mep_present = {
        "electrical_layers": [d["name"] for d in layer_domains["electrical"]],
        "plumbing_layers": [d["name"] for d in layer_domains["plumbing"]],
        "hvac_layers": [d["name"] for d in layer_domains["hvac"]],
        "item_count": len(mep_items),
        "note": (
            "已从水电/暖通图层与相关文字抽取点位。"
            if mep_items or has_mep_layers
            else "本图未发现独立水电/暖通图层；若另有水电图纸请放入工作区后重新解析。"
        ),
    }
    for v in room_ceilings:
        lx, ly = to_local(v.get("x"), v.get("y"))
        v["x_local"] = lx
        v["y_local"] = ly
    furniture_alignment = {"status": "empty", "method": "none", "dx": 0.0, "dy": 0.0}
    furn_points = [
        (float(item["x"]), float(item["y"]))
        for item in furniture_items
        if item.get("x") is not None and item.get("y") is not None
    ]
    save_stage_locals(ctx, locals(), (
        'a',
        'absorbed_sliver_walls',
        'aligned_opening_walls',
        'b',
        'beam',
        'beam_lines',
        'beams',
        'ceiling_outlines',
        'ceiling_segments',
        'ceiling_zones',
        'center',
        'd',
        'dist',
        'domain',
        'e',
        'end_point',
        'ends',
        'furn_points',
        'furniture_alignment',
        'has_mep_layers',
        'hinge',
        'hosted_openings',
        'it',
        'item',
        'k',
        'layer',
        'low_walls',
        'lx',
        'ly',
        'mep_items',
        'mep_present',
        'mep_text_re',
        'o',
        'p',
        'pairs',
        'points',
        'pts',
        'q',
        'radius',
        'raw',
        'raw_radius',
        'room',
        'start_point',
        'sweep',
        'v',
        'verts',
        'window_openings',
        'x',
        'y',
    ))

