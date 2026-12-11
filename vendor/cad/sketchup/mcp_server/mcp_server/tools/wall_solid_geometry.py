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
    """Return the 2D footprint quad for a wall (world XY, mm)."""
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
    return [
        (x1 + nx * left, y1 + ny * left),
        (x1 - nx * right, y1 - ny * right),
        (x2 - nx * right, y2 - ny * right),
        (x2 + nx * left, y2 + ny * left),
    ]


def wall_height_range(wall: dict[str, Any]) -> tuple[float, float]:
    try:
        base = float(wall.get("base_elevation", 0) or 0)
        height = float(wall.get("height") or 0)
    except (TypeError, ValueError):
        return 0.0, 0.0
    return base, base + height


def heights_overlap(a: dict[str, Any], b: dict[str, Any], *, tol: float = 1.0) -> bool:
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
