"""Plan door and window cuts. Unknown height stays incomplete."""

from __future__ import annotations

from .sketchup_component_registry import lookup_component


def plan_openings(openings: list[dict], walls: list[dict]) -> dict:
    wall_ids = {wall.get("wall_id") for wall in walls}
    planned = []
    issues = []
    for opening in openings:
        kind = str(opening.get("type") or opening.get("opening_type") or "opening")
        mapping = lookup_component("window" if "window" in kind else "door")
        host = opening.get("host_wall") or opening.get("host_wall_id")
        status = "ready"
        if host not in wall_ids:
            status = "review_required"
            issues.append({"opening_id": opening.get("opening_id"), "reason": "没有宿主墙"})
        if opening.get("width") is None or opening.get("height") is None:
            status = "incomplete"
            issues.append({"opening_id": opening.get("opening_id"), "reason": "宽或高缺失，只保留二维洞口记录"})
        planned.append(
            {
                "opening_id": opening.get("opening_id"),
                "host_wall_id": host,
                "opening_type": kind,
                "width": opening.get("width"),
                "height": opening.get("height"),
                "sill_height": opening.get("sill_height"),
                "position": opening.get("offset") if opening.get("offset") is not None else opening.get("center"),
                "swing_direction": opening.get("swing_direction"),
                "component_id": mapping.get("component_path"),
                "mapping_status": mapping.get("mapping_status"),
                "modeling_status": status,
                "source": opening.get("source") or opening.get("width_source"),
            }
        )
    return {"openings": planned, "issues": issues}
