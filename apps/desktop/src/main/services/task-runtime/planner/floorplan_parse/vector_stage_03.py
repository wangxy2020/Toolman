from __future__ import annotations

import math
import re
from collections import defaultdict
from .constants import *
from .runtime import save_stage_locals, root, REQUESTED_SOURCE, out_md, out_json
from .helpers_01 import rel
from .helpers_01 import _seg_length
from .helpers_09 import absorb_sliver_walls
from .helpers_01 import drop_draft_segs_covered_by_structural
from .helpers_08 import iter_drawn_arcs
from .helpers_09 import merge_overlapping_collinear_walls
from .helpers_10 import drop_crossed_fixture_outlines, pair_wall_faces
from .helpers_08 import parse_marked_mm
from .helpers_08 import wall_face_is_door_leaf

def run(ctx: dict) -> None:
    add_seg = ctx['add_seg']
    cad_to_mm = ctx['cad_to_mm']
    cluster = ctx['cluster']
    doc = ctx['doc']
    dx = ctx['dx']
    dy = ctx['dy']
    e = ctx['e']
    ents = ctx['ents']
    extent = ctx['extent']
    heights = ctx['heights']
    i = ctx['i']
    key = ctx['key']
    labeled = ctx['labeled']
    left = ctx['left']
    m = ctx['m']
    north_vector = ctx['north_vector']
    p = ctx['p']
    primary = ctx['primary']
    raw_segs = ctx['raw_segs']
    right = ctx['right']
    s = ctx['s']
    t = ctx['t']
    v = ctx['v']
    value = ctx['value']
    wall_candidate_source = ctx.get('wall_candidate_source') or 'layer_name'
    wall_layer_set = ctx['wall_layer_set']
    x = ctx['x']
    x1 = ctx['x1']
    x2 = ctx['x2']
    y = ctx['y']
    y1 = ctx['y1']
    y2 = ctx['y2']
    for e in ents:
        layer = str(getattr(e.dxf, "layer", "") or "")
        if wall_layer_set and layer not in wall_layer_set:
            continue
        if not wall_layer_set and not re.search(r"墙|WALL|FH-\d+", layer, re.I):
            continue
        dt = e.dxftype()
        try:
            if dt == "LINE":
                s, t = e.dxf.start, e.dxf.end
                add_seg(raw_segs, s.x, s.y, t.x, t.y, layer)
            elif dt == "LWPOLYLINE":
                pts = [(float(p[0]), float(p[1])) for p in e.get_points("xy")]
                if e.closed and pts:
                    pts = pts + [pts[0]]
                for i in range(len(pts) - 1):
                    add_seg(raw_segs, pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1], layer)
            elif dt == "POLYLINE":
                pts = [(float(v.dxf.location.x), float(v.dxf.location.y)) for v in e.vertices]
                if bool(getattr(e, "is_closed", False)) and pts:
                    pts = pts + [pts[0]]
                for i in range(len(pts) - 1):
                    add_seg(raw_segs, pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1], layer)
        except Exception:
            continue
    if wall_candidate_source == "geometry" and len(raw_segs) > 600:
        raw_segs = sorted(raw_segs, key=_seg_length, reverse=True)[:400]
    raw_segs = drop_draft_segs_covered_by_structural(raw_segs)
    wall_cluster_selection = "largest_wall_cluster"
    all_wall_segs = list(raw_segs)
    if len(raw_segs) > 1:
        parent = list(range(len(raw_segs)))

        def find_root(index):
            while parent[index] != index:
                parent[index] = parent[parent[index]]
                index = parent[index]
            return index

        def union(left, right):
            a, b = find_root(left), find_root(right)
            if a != b:
                parent[b] = a

        def point_segment_distance(px, py, seg):
            dx, dy = seg["x2"] - seg["x1"], seg["y2"] - seg["y1"]
            denom = dx * dx + dy * dy
            if denom <= 1e-9:
                return math.hypot(px - seg["x1"], py - seg["y1"])
            t = max(0.0, min(1.0, ((px - seg["x1"]) * dx + (py - seg["y1"]) * dy) / denom))
            return math.hypot(px - (seg["x1"] + t * dx), py - (seg["y1"] + t * dy))

        for i, left in enumerate(raw_segs):
            for j in range(i + 1, len(raw_segs)):
                right = raw_segs[j]
                gap = min(
                    point_segment_distance(left["x1"], left["y1"], right),
                    point_segment_distance(left["x2"], left["y2"], right),
                    point_segment_distance(right["x1"], right["y1"], left),
                    point_segment_distance(right["x2"], right["y2"], left),
                )
                if gap <= 3000.0:
                    union(i, j)
        groups = defaultdict(list)
        for i, seg in enumerate(raw_segs):
            groups[find_root(i)].append(seg)
        clusters = list(groups.values())
        if len(clusters) > 1:
            primary_points = [labeled[i] for i in primary if labeled[i].get("x") is not None]
            if primary_points:
                px = sum(point["x"] for point in primary_points) / len(primary_points)
                py = sum(point["y"] for point in primary_points) / len(primary_points)
                chosen_cluster = min(
                    clusters,
                    key=lambda cluster: (
                        min(point_segment_distance(px, py, seg) for seg in cluster),
                        -sum(_seg_length(seg) for seg in cluster),
                    ),
                )
                wall_cluster_selection = "nearest_primary_room_labels"
            else:
                chosen_cluster = max(
                    clusters,
                    key=lambda cluster: (sum(_seg_length(seg) for seg in cluster), len(cluster)),
                )
            raw_segs = chosen_cluster
            wall_cluster_selection += f"; selected_of_{len(clusters)}"
        from .plan_region import summarize_plan_candidates

        ctx["plan_candidates"] = summarize_plan_candidates(
            clusters, raw_segs if len(clusters) > 1 else clusters[0], ctx.get("cad_to_mm") or 1.0
        )
    wall_xs = [seg[key] for seg in raw_segs for key in ("x1", "x2")]
    wall_ys = [seg[key] for seg in raw_segs for key in ("y1", "y2")]
    if wall_xs and wall_ys:
        extent = {
            "min_x": min(wall_xs),
            "min_y": min(wall_ys),
            "max_x": max(wall_xs),
            "max_y": max(wall_ys),
            "width": max(wall_xs) - min(wall_xs),
            "depth": max(wall_ys) - min(wall_ys),
        }
    source_wall_extent = dict(extent) if extent else None
    ox = extent["min_x"] if extent else 0.0
    oy = extent["min_y"] if extent else 0.0
    scale = 1.0
    north_rotation_rad = (
        math.pi / 2.0 - math.atan2(north_vector[1], north_vector[0])
        if north_vector is not None
        else 0.0
    )
    north_cos, north_sin = math.cos(north_rotation_rad), math.sin(north_rotation_rad)
    def rotate_source_point(x, y):
        dx, dy = float(x) - ox, float(y) - oy
        return dx * north_cos - dy * north_sin, dx * north_sin + dy * north_cos
    rotated_wall_points = [
        rotate_source_point(seg[key], seg["y1"] if key == "x1" else seg["y2"])
        for seg in raw_segs
        for key in ("x1", "x2")
    ]
    rotated_min_x = min((point[0] for point in rotated_wall_points), default=0.0)
    rotated_min_y = min((point[1] for point in rotated_wall_points), default=0.0)
    rotated_max_x = max((point[0] for point in rotated_wall_points), default=0.0)
    rotated_max_y = max((point[1] for point in rotated_wall_points), default=0.0)
    extent = {
        "min_x": 0.0,
        "min_y": 0.0,
        "max_x": rotated_max_x - rotated_min_x,
        "max_y": rotated_max_y - rotated_min_y,
        "width": rotated_max_x - rotated_min_x,
        "depth": rotated_max_y - rotated_min_y,
    }
    def to_local(x, y):
        if x is None or y is None:
            return None, None
        rotated_x, rotated_y = rotate_source_point(x, y)
        return round((rotated_x - rotated_min_x) * scale, 1), round((rotated_y - rotated_min_y) * scale, 1)
    def raw_to_mm(value):
        return float(value) * cad_to_mm
    walls = []
    seen = set()
    for seg in raw_segs:
        x1, y1 = to_local(seg["x1"], seg["y1"])
        x2, y2 = to_local(seg["x2"], seg["y2"])
        # Opposite diagonals share a bounding box. Key the actual endpoints so
        # an X inside a fixture outline is not collapsed to one stroke.
        key = (*sorted(((x1, y1), (x2, y2))), round(seg["thickness"]))
        if key in seen:
            continue
        seen.add(key)
        walls.append(
            {
                "wall_id": f"wall_{len(walls) + 1:03d}",
                "path": [[x1, y1, 0.0], [x2, y2, 0.0]],
                "thickness": seg["thickness"],
                "layer": "Walls",
                "cad_layer": seg["layer"],
                "confidence": 0.72,
                "space_refs": ["import_001_space_001"],
            }
        )
    swing_arcs = []
    for center, start_point, end_point, raw_radius, sweep in iter_drawn_arcs(ents):
        radius = raw_radius * cad_to_mm
        if not DOOR_SWING_MIN_RADIUS_MM <= radius <= 1300.0 or not 80.0 <= sweep <= 100.0:
            continue
        hinge, *ends = [
            to_local(raw_to_mm(float(p.x)), raw_to_mm(float(p.y)))
            for p in (center, start_point, end_point)
        ]
        if -1000 <= hinge[0] <= extent["width"] + 1000 and -1000 <= hinge[1] <= extent["depth"] + 1000:
            swing_arcs.append(
                {"hinge": hinge, "ends": ends, "radius": round(radius * scale, 1), "source": "wall_plan"}
            )
    walls, dropped_fixture_outlines = drop_crossed_fixture_outlines(walls)
    leaf_walls = [wall for wall in walls if wall_face_is_door_leaf(wall, swing_arcs)]
    walls = [wall for wall in walls if wall not in leaf_walls]
    walls, wall_face_pairing = pair_wall_faces(walls)
    wall_face_pairing["dropped_fixture_outline_count"] = dropped_fixture_outlines + int(
        wall_face_pairing.get("dropped_fixture_outline_count") or 0
    )
    wall_face_pairing["dropped_door_leaf_count"] = len(leaf_walls)
    wall_face_pairing["merged_collinear_overlap_count"] = merge_overlapping_collinear_walls(walls)
    absorbed_sliver_walls = absorb_sliver_walls(walls)
    width_mm = round((extent["width"] if extent else 6000) * scale, 1)
    depth_mm = round((extent["depth"] if extent else 4000) * scale, 1)
    height_mm = None
    height_source = "unknown"
    clear_height_mm = None
    clear_height_source = "unknown"
    for t in heights:
        m = SHEET_CEILING_RE.search(t)
        if m:
            clear_height_mm = parse_marked_mm(m.group(1), m.group(2))
            clear_height_source = "drawing_dimension"
            break
    # Overlay is drawn later from the wall centerlines that will be modeled.
    # Raw CAD face lines look correct even when pairing or import drops a wall.
    wall_overlay_preview, wall_overlay_png, wall_overlay_error = None, None, None
    design_notes = []
    furniture_labels = []
    save_stage_locals(ctx, locals(), (
        'a',
        'absorbed_sliver_walls',
        'all_wall_segs',
        'b',
        'center',
        'chosen_cluster',
        'clusters',
        'denom',
        'depth_mm',
        'design_notes',
        'dt',
        'dx',
        'dy',
        'e',
        'end_point',
        'ends',
        'extent',
        'find_root',
        'furniture_labels',
        'gap',
        'groups',
        'height_mm',
        'height_source',
        'clear_height_mm',
        'clear_height_source',
        'hinge',
        'i',
        'index',
        'j',
        'key',
        'layer',
        'leaf_walls',
        'left',
        'm',
        'north_cos',
        'north_rotation_rad',
        'north_sin',
        'ox',
        'oy',
        'p',
        'parent',
        'point',
        'point_segment_distance',
        'primary_points',
        'pts',
        'px',
        'py',
        'radius',
        'raw_radius',
        'raw_segs',
        'raw_to_mm',
        'right',
        'rotate_source_point',
        'rotated_max_x',
        'rotated_max_y',
        'rotated_min_x',
        'rotated_min_y',
        'rotated_wall_points',
        'rotated_x',
        'rotated_y',
        's',
        'scale',
        'seen',
        'seg',
        'source_wall_extent',
        'start_point',
        'sweep',
        'swing_arcs',
        't',
        'to_local',
        'union',
        'v',
        'wall',
        'wall_cluster_selection',
        'wall_face_pairing',
        'wall_overlay_error',
        'wall_overlay_png',
        'wall_overlay_preview',
        'wall_xs',
        'wall_ys',
        'walls',
        'width_mm',
        'x1',
        'x2',
        'y1',
        'y2',
    ))

