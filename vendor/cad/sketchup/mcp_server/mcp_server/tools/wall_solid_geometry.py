"""Wall solid footprint helpers for butt trim and geometry QA.

Centerline topology alone cannot decide whether SketchUp will show overlapping
prisms. These helpers build the 2D footprint from path/thickness/alignment and
test polygon overlap (SAT), independent of axis-aligned bounding boxes.
"""

from __future__ import annotations

import math
from typing import Any

Point2 = tuple[float, float]
Polygon = list[Point2]


def wall_offsets(thickness: float, alignment: str | None) -> tuple[float, float]:
    """Return (left_offset, right_offset) along the left-hand normal."""
    t = max(float(thickness), 0.0)
    align = alignment or "center"
    if align == "inner":
        return t, 0.0
    if align == "outer":
        return 0.0, t
    return t / 2.0, t / 2.0


def wall_footprint(wall: dict[str, Any]) -> Polygon | None:
    """Return the 2D footprint quad for a wall (world XY, mm).

    Order is start-left, start-right, end-right, end-left (left = left-hand
    normal of the path), matching the bridge's wall vertices. Valid
    ``end_cuts`` replace the square end corners with the drawn joint corners.
    """
    path = wall.get("path")
    if not isinstance(path, list) or len(path) < 2:
        return None
    try:
        x1, y1 = float(path[0][0]), float(path[0][1])
        x2, y2 = float(path[-1][0]), float(path[-1][1])
        thickness = float(wall.get("thickness") or 0)
    except (TypeError, ValueError, IndexError):
        return None
    length = math.hypot(x2 - x1, y2 - y1)
    if length < 1e-6 or thickness <= 0:
        return None
    ux, uy = (x2 - x1) / length, (y2 - y1) / length
    nx, ny = -uy, ux
    left, right = wall_offsets(thickness, wall.get("alignment"))
    start_left, start_right = (x1 + nx * left, y1 + ny * left), (x1 - nx * right, y1 - ny * right)
    end_right, end_left = (x2 - nx * right, y2 - ny * right), (x2 + nx * left, y2 + ny * left)
    cuts = valid_end_cuts(wall)
    if cuts.get("start"):
        start_left, start_right = cuts["start"]
    if cuts.get("end"):
        end_left, end_right = cuts["end"]
    return [start_left, start_right, end_right, end_left]


END_CUT_MIN_SIN = math.sin(math.radians(10.0))
END_CUT_MAX_SIN = math.sin(math.radians(87.0))
END_CUT_SLACK_MM = 60.0


def valid_end_cuts(wall: dict[str, Any]) -> dict[str, tuple[Point2, Point2]]:
    """Return usable end_cuts {"start"/"end": (left, right)}; malformed or far-off corners are ignored."""
    raw = wall.get("end_cuts")
    path = wall.get("path")
    if not isinstance(raw, dict) or not isinstance(path, list) or len(path) != 2:
        return {}
    try:
        thickness = float(wall.get("thickness") or 0)
        ends = {
            "start": (float(path[0][0]), float(path[0][1])),
            "end": (float(path[1][0]), float(path[1][1])),
        }
    except (TypeError, ValueError, IndexError):
        return {}
    limit = thickness / END_CUT_MIN_SIN + END_CUT_SLACK_MM
    cuts: dict[str, tuple[Point2, Point2]] = {}
    for key, (ex, ey) in ends.items():
        corners = raw.get(key)
        if not isinstance(corners, (list, tuple)) or len(corners) != 2:
            continue
        try:
            points = tuple((float(c[0]), float(c[1])) for c in corners)
        except (TypeError, ValueError, IndexError):
            continue
        if all(math.isfinite(v) for p in points for v in p) and all(
            math.hypot(px - ex, py - ey) <= limit for px, py in points
        ):
            cuts[key] = points  # type: ignore[assignment]
    return cuts


def _line_hit(p: Point2, u: Point2, q: Point2, v: Point2) -> Point2 | None:
    cross = u[0] * v[1] - u[1] * v[0]
    if abs(cross) < 1e-9:
        return None
    t = ((q[0] - p[0]) * v[1] - (q[1] - p[1]) * v[0]) / cross
    return (p[0] + u[0] * t, p[1] + u[1] * t)


def _wall_frame(wall: Any) -> dict[str, Any] | None:
    if not isinstance(wall, dict):
        return None
    path = wall.get("path")
    if not isinstance(path, list) or len(path) != 2:
        return None
    try:
        x1, y1 = float(path[0][0]), float(path[0][1])
        x2, y2 = float(path[1][0]), float(path[1][1])
        thickness = float(wall.get("thickness") or 0)
    except (TypeError, ValueError, IndexError):
        return None
    length = math.hypot(x2 - x1, y2 - y1)
    if length < 1.0 or thickness <= 0:
        return None
    u = ((x2 - x1) / length, (y2 - y1) / length)
    left, right = wall_offsets(thickness, wall.get("alignment"))
    return {
        "p": (x1, y1),
        "ends": {"start": (x1, y1), "end": (x2, y2)},
        "u": u,
        "n": (-u[1], u[0]),
        "len": length,
        "t": thickness,
        "faces": {1: left, -1: -right},
    }


def _face(frame: dict[str, Any], side: int) -> tuple[Point2, Point2]:
    off = frame["faces"][side]
    return (frame["p"][0] + frame["n"][0] * off, frame["p"][1] + frame["n"][1] * off), frame["u"]


def oblique_end_cuts(walls: dict[str, Any]) -> dict[str, dict[str, list[list[float]]]]:
    """Corner points that close oblique wall joints exactly.

    Rectangular prisms that meet at a skewed angle always leave a wedge gap or
    an overlap. For an oblique L joint both ends share the cut through the
    intersections of their inner faces and of their outer faces; for an
    oblique T joint the branch end is cut along the through wall's near face.
    Square (≈90°) and near-parallel joints are left to butt alignment.
    """
    frames = {wid: f for wid, w in walls.items() if (f := _wall_frame(w)) is not None}
    cuts: dict[str, dict[str, list[list[float]]]] = {}
    for a_id, a in frames.items():
        for end_key, end_point in a["ends"].items():
            if end_key in cuts.get(a_id, {}):
                continue
            into_a = a["u"] if end_key == "start" else (-a["u"][0], -a["u"][1])
            best = None
            for b_id, b in frames.items():
                if b_id == a_id:
                    continue
                sin = abs(a["u"][0] * b["u"][1] - a["u"][1] * b["u"][0])
                if not END_CUT_MIN_SIN <= sin <= END_CUT_MAX_SIN:
                    continue
                hit = _line_hit(a["p"], a["u"], b["p"], b["u"])
                if hit is None:
                    continue
                reach = max(a["t"], b["t"]) / sin + END_CUT_SLACK_MM
                dist = math.hypot(hit[0] - end_point[0], hit[1] - end_point[1])
                if dist > reach:
                    continue
                b_end = min(
                    b["ends"].items(),
                    key=lambda item: math.hypot(item[1][0] - hit[0], item[1][1] - hit[1]),
                )
                b_param = (hit[0] - b["p"][0]) * b["u"][0] + (hit[1] - b["p"][1]) * b["u"][1]
                if math.hypot(b_end[1][0] - hit[0], b_end[1][1] - hit[1]) <= reach:
                    kind = "L"
                elif reach <= b_param <= b["len"] - reach:
                    kind = "T"
                else:
                    continue
                if best is None or dist < best[0]:
                    best = (dist, b_id, b, kind, b_end[0], hit)
            if best is None:
                continue
            _dist, b_id, b, kind, b_end_key, hit = best
            if kind == "L":
                into_b = b["u"] if b_end_key == "start" else (-b["u"][0], -b["u"][1])
                side_a = 1 if a["n"][0] * into_b[0] + a["n"][1] * into_b[1] > 0 else -1
                side_b = 1 if b["n"][0] * into_a[0] + b["n"][1] * into_a[1] > 0 else -1
                inner = _line_hit(*_face(a, side_a), *_face(b, side_b))
                outer = _line_hit(*_face(a, -side_a), *_face(b, -side_b))
                if inner is None or outer is None:
                    continue
                a_corners = (inner, outer) if side_a > 0 else (outer, inner)
                b_corners = (inner, outer) if side_b > 0 else (outer, inner)
                if not _corners_near(a_corners, hit, a, b) or not _corners_near(b_corners, hit, a, b):
                    continue
                if b_end_key in cuts.get(b_id, {}):
                    continue
                cuts.setdefault(a_id, {})[end_key] = [[round(v, 1) for v in p] for p in a_corners]
                cuts.setdefault(b_id, {})[b_end_key] = [[round(v, 1) for v in p] for p in b_corners]
            else:
                near_side = 1 if b["n"][0] * into_a[0] + b["n"][1] * into_a[1] > 0 else -1
                face = _face(b, near_side)
                left = _line_hit(*_face(a, 1), *face)
                right = _line_hit(*_face(a, -1), *face)
                if left is None or right is None or not _corners_near((left, right), hit, a, b):
                    continue
                cuts.setdefault(a_id, {})[end_key] = [[round(v, 1) for v in p] for p in (left, right)]
    return cuts


def _corners_near(corners: tuple[Point2, Point2], hit: Point2, a: dict[str, Any], b: dict[str, Any]) -> bool:
    """Joint corners must stay within the joint's own extent around the centerline intersection."""
    sin = abs(a["u"][0] * b["u"][1] - a["u"][1] * b["u"][0])
    limit = max(a["t"], b["t"]) / max(sin, END_CUT_MIN_SIN) + END_CUT_SLACK_MM
    return all(math.hypot(p[0] - hit[0], p[1] - hit[1]) <= limit for p in corners)


def apply_oblique_end_cuts(walls: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
    """Return walls with fresh ``end_cuts`` on oblique joints (stale cuts dropped)."""
    cleaned = {
        wid: ({k: v for k, v in w.items() if k != "end_cuts"} if isinstance(w, dict) else w)
        for wid, w in walls.items()
    }
    try:
        cuts = oblique_end_cuts(cleaned)
    except (TypeError, ValueError, ZeroDivisionError):
        cuts = {}
    for wid, wall_cuts in cuts.items():
        cleaned[wid]["end_cuts"] = wall_cuts
    return cleaned, {
        "cut_wall_count": len(cuts),
        "cut_end_count": sum(len(v) for v in cuts.values()),
    }


def wall_height_range(wall: dict[str, Any]) -> tuple[float, float]:
    try:
        base = float(wall.get("base_elevation", 0) or 0)
        height = float(wall.get("height") or 0)
    except (TypeError, ValueError):
        return 0.0, 0.0
    return base, base + height


def heights_overlap(a: dict[str, Any], b: dict[str, Any], *, tol: float = 1.0) -> bool:
    # Unknown height is not a zero-height wall. Keep the plan overlap check.
    if not isinstance(a.get("height"), (int, float)) or not isinstance(b.get("height"), (int, float)):
        return True
    a0, a1 = wall_height_range(a)
    b0, b1 = wall_height_range(b)
    return not (a1 <= b0 + tol or b1 <= a0 + tol)


def _project(poly: Polygon, axis: Point2) -> tuple[float, float]:
    ax, ay = axis
    vals = [p[0] * ax + p[1] * ay for p in poly]
    return min(vals), max(vals)


def _edge_axes(poly: Polygon) -> list[Point2]:
    axes: list[Point2] = []
    for index in range(len(poly)):
        x1, y1 = poly[index]
        x2, y2 = poly[(index + 1) % len(poly)]
        dx, dy = x2 - x1, y2 - y1
        length = math.hypot(dx, dy)
        if length <= 1e-9:
            continue
        # Outward-ish normal of the edge.
        axes.append((-dy / length, dx / length))
    return axes


def polygons_overlap(a: Polygon, b: Polygon, *, eps: float = 1e-3) -> bool:
    """True when polygons overlap with positive area (touching edge-only is False)."""
    for axis in _edge_axes(a) + _edge_axes(b):
        a0, a1 = _project(a, axis)
        b0, b1 = _project(b, axis)
        if a1 <= b0 + eps or b1 <= a0 + eps:
            return False
    return True


def point_in_polygon(point: Point2, poly: Polygon, *, eps: float = 1.0) -> bool:
    """Convex polygon inclusion with boundary tolerance (mm)."""
    if len(poly) < 3:
        return False
    px, py = point
    sign = 0
    for index in range(len(poly)):
        x1, y1 = poly[index]
        x2, y2 = poly[(index + 1) % len(poly)]
        cross = (x2 - x1) * (py - y1) - (y2 - y1) * (px - x1)
        if abs(cross) <= eps:
            continue
        side = 1 if cross > 0 else -1
        if sign == 0:
            sign = side
        elif side != sign:
            return False
    return True


def overlap_depth_mm(a: Polygon, b: Polygon) -> float:
    """Minimum penetration depth across SAT axes (0 if separated/touching)."""
    min_depth = float("inf")
    for axis in _edge_axes(a) + _edge_axes(b):
        a0, a1 = _project(a, axis)
        b0, b1 = _project(b, axis)
        if a1 <= b0 or b1 <= a0:
            return 0.0
        depth = min(a1, b1) - max(a0, b0)
        min_depth = min(min_depth, depth)
    if min_depth is float("inf"):
        return 0.0
    return max(0.0, float(min_depth))


def butt_inset_from_long_wall(long_wall: dict[str, Any]) -> float:
    """How far a short centerline should stop from the long centerline.

    Uses the long wall's actual half-extent from alignment/thickness so mixed
    thicknesses do not rely on a fixed half-thickness rule for the short wall.
    """
    left, right = wall_offsets(
        float(long_wall.get("thickness") or 0),
        long_wall.get("alignment"),
    )
    return max(left, right)
