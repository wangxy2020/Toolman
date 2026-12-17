from __future__ import annotations

import math
from .constants import *

from .helpers_03 import _axis_param
from .helpers_03 import _greedy_nearest
from .helpers_03 import _normal_offset
from .helpers_03 import _opening_center
from .helpers_03 import _point_on
from .helpers_03 import _wall_line

def pair_beam_lines(lines: list) -> list:
    """Pair the two drawn edges of each beam into a centerline span with the drawn width."""
    segs = []
    for line in lines:
        (x1, y1), (x2, y2) = line
        length = math.hypot(x2 - x1, y2 - y1)
        if length >= 200.0:
            segs.append({"p": (x1, y1), "u": ((x2 - x1) / length, (y2 - y1) / length), "len": length})
    candidates = []
    for i, a in enumerate(segs):
        for j in range(i + 1, len(segs)):
            b = segs[j]
            if abs(a["u"][0] * b["u"][1] - a["u"][1] * b["u"][0]) > WALL_FACE_PARALLEL_SIN:
                continue
            spacing = abs(_normal_offset(a, b["p"]))
            if not 80.0 <= spacing <= 800.0:
                continue
            b0, b1 = sorted((_axis_param(a, b["p"]), _axis_param(a, _point_on(b, b["len"]))))
            lo, hi = max(0.0, b0), min(a["len"], b1)
            if hi - lo < 0.5 * min(a["len"], b["len"]):
                continue
            candidates.append((spacing, i, j, lo, hi))
    beams, used = [], set()
    for spacing, i, j, lo, hi in sorted(candidates):
        if i in used or j in used:
            continue
        used.update((i, j))
        a, b = segs[i], segs[j]
        half = _normal_offset(a, b["p"]) / 2.0
        p0, p1 = _point_on(a, lo, half), _point_on(a, hi, half)
        beams.append(
            {"path": [[round(p0[0], 1), round(p0[1], 1), 0.0], [round(p1[0], 1), round(p1[1], 1), 0.0]], "width": round(spacing, 1)}
        )
    return beams

def host_beam_passages(wall_list: list, beams: list, beam_marks: list, existing: list) -> list:
    """A beam over a wall gap becomes a full-width passage opening; the wall above it is the beam.

    Gaps already holding a door or window, and beams over solid wall, are left alone.
    """
    hosted = []
    for beam in beams:
        path = beam["path"]
        center = ((path[0][0] + path[1][0]) / 2.0, (path[0][1] + path[1][1]) / 2.0)
        best = None
        for wall in wall_list:
            line = _wall_line(wall)
            if line is None:
                continue
            reach = max(float(wall.get("thickness") or 120.0), float(beam.get("width") or 0.0)) / 2.0 + 60.0
            if abs(_normal_offset(line, center)) > reach or not 0.0 <= _axis_param(line, center) <= line["len"]:
                continue
            t_center = _axis_param(line, center)
            gap = next((g for g in wall.get("opening_gaps", []) if g[0] - 1.0 <= t_center <= g[1] + 1.0), None)
            if gap is None:
                continue
            dist = abs(_normal_offset(line, center))
            if best is None or dist < best[0]:
                best = (dist, wall, gap)
        if best is None:
            continue
        _dist, wall, (g0, g1) = best
        if any(
            other["host_wall"] == wall["wall_id"]
            and min(other["offset"] + other["width"], g1) - max(other["offset"], g0) > 0.5 * min(other["width"], g1 - g0)
            for other in existing + hosted
        ):
            continue
        hosted.append(
            {
                "type": "opening",
                "host_wall": wall["wall_id"],
                "offset": round(float(g0), 1),
                "width": round(float(g1) - float(g0), 1),
                "sill_height": 0.0,
                "layer": "Other",
                "center": [round(center[0], 1), round(center[1], 1), 0.0],
                "beam_width": beam.get("width"),
                "source": "beam_over_wall_gap",
                "host_status": "hosted",
            }
        )
    chosen = _greedy_nearest(hosted, beam_marks or [], _opening_center, OPENING_MARK_MAX_DIST_MM)
    for index, item in enumerate(hosted):
        mark = beam_marks[chosen[index]] if index in chosen else None
        item.update(
            {
                "opening_id": f"passage_{index + 1:03d}",
                "height": float(mark["mm"]) if mark else None,
                "height_source": "beam_height_marks" if mark else "unknown",
                "nearest_room": (mark or {}).get("nearest_room"),
                "confidence": 0.75 if mark else 0.5,
                "needs_confirmation": mark is None,
            }
        )
    return hosted

def _mark_point(mark: dict):
    x, y = mark.get("x_local"), mark.get("y_local")
    if x is None or y is None:
        return None
    return float(x), float(y)

def _point_to_wall_distance(px: float, py: float, wall: dict) -> float:
    line = _wall_line(wall)
    if line is None:
        return 1e9
    dx, dy = px - line["p"][0], py - line["p"][1]
    along = max(0.0, min(line["len"], dx * line["u"][0] + dy * line["u"][1]))
    qx = line["p"][0] + line["u"][0] * along
    qy = line["p"][1] + line["u"][1] * along
    return math.hypot(px - qx, py - qy)

def assign_wall_height_marks(walls: list, marks: list) -> list:
    """「墙高1.03」-style marks set the height of the nearest wall (parapets, low partitions)."""
    assigned = []
    for mark in marks or []:
        point = _mark_point(mark)
        mm = mark.get("mm")
        if point is None or not isinstance(mm, (int, float)) or not 100.0 <= mm <= 6000.0:
            continue
        best = None
        for wall in walls:
            dist = _point_to_wall_distance(point[0], point[1], wall)
            if dist <= WALL_HEIGHT_MARK_MAX_DIST_MM and (best is None or dist < best[0]):
                best = (dist, wall)
        if best is None:
            continue
        wall = best[1]
        wall["height"] = float(mm)
        wall["height_source"] = "wall_height_mark"
        assigned.append({"wall_id": wall.get("wall_id"), "height": float(mm), "text": mark.get("text")})
    return assigned

def _polygon_contains(polygon: list, point: tuple) -> bool:
    inside = False
    x, y = point
    for i in range(len(polygon)):
        x1, y1 = polygon[i][0], polygon[i][1]
        x2, y2 = polygon[i - 1][0], polygon[i - 1][1]
        if (y1 > y) != (y2 > y) and x < (x2 - x1) * (y - y1) / ((y2 - y1) or 1e-9) + x1:
            inside = not inside
    return inside

def _polygon_centroid(polygon: list) -> tuple:
    return (
        sum(point[0] for point in polygon) / len(polygon),
        sum(point[1] for point in polygon) / len(polygon),
    )

def _beam_polygon(beam: dict) -> list:
    line = _wall_line({"path": beam["path"]})
    if line is None:
        return []
    half = float(beam.get("width") or 0.0) / 2.0
    return [
        [round(v, 1) for v in _point_on(line, 0.0, -half)],
        [round(v, 1) for v in _point_on(line, line["len"], -half)],
        [round(v, 1) for v in _point_on(line, line["len"], half)],
        [round(v, 1) for v in _point_on(line, 0.0, half)],
    ]

def ceiling_loops_from_segments(segments: list) -> list:
    """Closed faces formed by ceiling-layer segments, snapped to 5 mm so drawn corners meet."""
    if not segments:
        return []
    try:
        from shapely.geometry import LineString
        from shapely.ops import polygonize, unary_union
    except Exception:
        return []
    snap = lambda p: (round(p[0] / 5.0) * 5.0, round(p[1] / 5.0) * 5.0)
    lines, layer_of = [], {}
    for a, b, layer in segments:
        a, b = snap(a), snap(b)
        if a != b:
            lines.append(LineString([a, b]))
            layer_of.setdefault(layer, 0)
            layer_of[layer] += 1
    if not lines:
        return []
    layer = max(layer_of, key=layer_of.get)
    loops = []
    for polygon in polygonize(unary_union(lines)):
        if polygon.area < CEILING_LOOP_MIN_AREA_MM2:
            continue
        coords = [[round(x, 1), round(y, 1)] for x, y in list(polygon.exterior.coords)[:-1]]
        loops.append({"polygon": coords, "layer": layer})
    return loops

