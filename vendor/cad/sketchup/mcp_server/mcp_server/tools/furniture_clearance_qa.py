"""L3/L4 lightweight furniture clearance checks against space footprints.

Static stand-in for bridge ``measure_clearance`` during plan/QA (no live scene).
Pairwise center distances enforce a minimum semantic clearance between pieces.
"""

from __future__ import annotations

import math
import re
from typing import Any

from shapely.geometry import Point, Polygon

# Default mutual clearance when instance/rules omit clearance_mm (mm).
_DEFAULT_PAIRWISE_CLEARANCE_MM = 100.0
_SKIP_FLOOR_CHECK_RE = re.compile(
    r"door|window|mirror|opening|lighting|灯|门|窗|镜",
    re.IGNORECASE,
)


def _skip_floor_furniture_checks(instance_id: str, instance: dict[str, Any]) -> bool:
    """Doors/windows/mirrors/lights are wall-hosted — not floor footprint furniture."""
    blob = " ".join(
        str(instance.get(key) or "")
        for key in ("type", "name", "component_ref", "layer")
    )
    blob = f"{instance_id} {blob}"
    return bool(_SKIP_FLOOR_CHECK_RE.search(blob))


def _footprint_polygon(space: dict[str, Any]) -> Polygon | None:
    footprint = space.get("footprint")
    if isinstance(footprint, list) and len(footprint) >= 3:
        coords = []
        for point in footprint:
            if isinstance(point, (list, tuple)) and len(point) >= 2:
                coords.append((float(point[0]), float(point[1])))
        if len(coords) >= 3:
            if coords[0] != coords[-1]:
                coords.append(coords[0])
            poly = Polygon(coords)
            if poly.is_valid and not poly.is_empty:
                return poly
    bounds = space.get("bounds")
    if isinstance(bounds, dict):
        minimum = bounds.get("min")
        maximum = bounds.get("max")
        if (
            isinstance(minimum, list)
            and isinstance(maximum, list)
            and len(minimum) >= 2
            and len(maximum) >= 2
        ):
            minx, miny = float(minimum[0]), float(minimum[1])
            maxx, maxy = float(maximum[0]), float(maximum[1])
            return Polygon(
                [(minx, miny), (maxx, miny), (maxx, maxy), (minx, maxy), (minx, miny)]
            )
    return None


def _instance_xy(instance: dict[str, Any]) -> tuple[float, float] | None:
    position = instance.get("position") or instance.get("origin") or instance.get("center")
    if not isinstance(position, (list, tuple)) or len(position) < 2:
        return None
    try:
        return float(position[0]), float(position[1])
    except (TypeError, ValueError):
        return None


def assess_furniture_clearance(
    components: dict[str, Any],
    spaces: dict[str, Any],
    *,
    min_clearance_mm: float = 0.0,
    pairwise_clearance_mm: float = _DEFAULT_PAIRWISE_CLEARANCE_MM,
) -> dict[str, Any]:
    """Check centers inside footprints + pairwise clearance (measure_clearance proxy)."""
    blockers: list[dict[str, Any]] = []
    if not isinstance(components, dict) or not components:
        return {
            "status": "skipped",
            "passed": True,
            "checked": 0,
            "blockers": [],
        }
    polys: list[tuple[str, Polygon]] = []
    if isinstance(spaces, dict):
        for space_id, space in spaces.items():
            if not isinstance(space, dict):
                continue
            poly = _footprint_polygon(space)
            if poly is not None:
                polys.append((space_id, poly))

    checked = 0
    placed: list[tuple[str, float, float, float]] = []
    for instance_id, instance in components.items():
        if not isinstance(instance, dict):
            continue
        xy = _instance_xy(instance)
        if xy is None:
            continue
        if _skip_floor_furniture_checks(instance_id, instance):
            continue
        checked += 1
        point = Point(xy[0], xy[1])
        if polys:
            inside = any(
                poly.contains(point) or poly.buffer(min_clearance_mm).contains(point)
                for _, poly in polys
            )
            if not inside:
                blockers.append(
                    {
                        "level": "L4",
                        "relation": "furniture_outside_spaces",
                        "component_id": instance_id,
                        "detail": (
                            f"Component {instance_id} center is outside all "
                            "space footprints."
                        ),
                    }
                )
        try:
            required = float(
                instance.get("clearance_mm")
                or instance.get("min_clearance_mm")
                or pairwise_clearance_mm
            )
        except (TypeError, ValueError):
            required = pairwise_clearance_mm
        placed.append((instance_id, xy[0], xy[1], required))

    for i, (id_a, ax, ay, req_a) in enumerate(placed):
        for id_b, bx, by, req_b in placed[i + 1 :]:
            dist = math.hypot(ax - bx, ay - by)
            need = max(req_a, req_b)
            if dist + 1e-6 < need:
                blockers.append(
                    {
                        "level": "L3",
                        "relation": "furniture_pairwise_clearance",
                        "component_id": id_a,
                        "other_id": id_b,
                        "detail": (
                            f"Clearance {id_a}↔{id_b}={dist:.0f}mm "
                            f"< required {need:.0f}mm "
                            "(static proxy for measure_clearance)."
                        ),
                        "distance_mm": round(dist, 1),
                        "required_mm": need,
                    }
                )

    return {
        "status": "passed" if not blockers else "furniture_clearance_failed",
        "passed": len(blockers) == 0,
        "checked": checked,
        "blockers": blockers,
        "measure_clearance_proxy": True,
    }
