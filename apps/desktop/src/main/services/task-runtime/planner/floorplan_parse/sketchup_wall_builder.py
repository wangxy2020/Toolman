"""Plan wall solids and opening cuts. Do not invent height or thickness."""

from __future__ import annotations

import math

from .sketchup_component_registry import lookup_component


def wall_footprint(wall: dict) -> list[list[float]] | None:
    path = wall.get("path") or wall.get("centerline") or []
    thickness = wall.get("thickness")
    if len(path) < 2 or not isinstance(thickness, (int, float)) or thickness <= 0:
        return None
    x0, y0 = float(path[0][0]), float(path[0][1])
    x1, y1 = float(path[-1][0]), float(path[-1][1])
    length = math.hypot(x1 - x0, y1 - y0)
    if length < 1:
        return None
    nx, ny = -(y1 - y0) / length, (x1 - x0) / length
    half = float(thickness) / 2.0
    return [
        [x0 + nx * half, y0 + ny * half],
        [x1 + nx * half, y1 + ny * half],
        [x1 - nx * half, y1 - ny * half],
        [x0 - nx * half, y0 - ny * half],
    ]


def plan_walls(walls: list[dict], openings: list[dict], floor_id: str) -> dict:
    planned = []
    issues = []
    for wall in walls:
        mapping = lookup_component(str(wall.get("wall_type") or "unknown_wall"))
        height = wall.get("height")
        footprint = wall_footprint(wall)
        hosted = [item for item in openings if (item.get("host_wall") or item.get("host_wall_id")) == wall.get("wall_id")]
        status = "ready"
        if footprint is None or height is None:
            status = "incomplete"
            issues.append({"wall_id": wall.get("wall_id"), "reason": "墙高或厚度缺失，不生成实体墙"})
        cuts = []
        for opening in hosted:
            if opening.get("width") is None or opening.get("height") is None:
                status = "incomplete"
                issues.append({"opening_id": opening.get("opening_id"), "reason": "洞口宽高未知，不按常见尺寸开洞"})
                continue
            cuts.append(
                {
                    "opening_id": opening.get("opening_id"),
                    "offset": opening.get("offset"),
                    "width": opening.get("width"),
                    "height": opening.get("height"),
                    "sill_height": opening.get("sill_height"),
                }
            )
        planned.append(
            {
                "wall_id": wall.get("wall_id"),
                "floor_id": floor_id,
                "footprint": footprint,
                "centerline": wall.get("path") or wall.get("centerline"),
                "thickness": wall.get("thickness"),
                "height": height,
                "base_elevation": 0.0,
                "top_elevation": height,
                "wall_type": wall.get("wall_type") or "unknown_wall",
                "material": None,
                "openings": cuts,
                "component_id": mapping.get("component_path"),
                "modeling_status": status,
                "source": wall.get("source"),
                "operation": "create_wall_with_openings" if cuts and status == "ready" else ("create_wall" if status == "ready" else None),
            }
        )
    return {"walls": planned, "issues": issues, "manifold_check": "not_run_in_sketchup"}
