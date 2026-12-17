"""Collect height sources. Clear height is not treated as storey or wall height."""

from __future__ import annotations


def collect_heights(interpretation: dict, project_heights: dict | None = None) -> dict:
    project = project_heights if isinstance(project_heights, dict) else {}
    confirmed_project = project.get("confirmed") is True
    records = {
        "wall_height": _pick(interpretation.get("height_mm"), interpretation.get("height_source"), project.get("wall_height") if confirmed_project else None),
        "floor_height": _pick(interpretation.get("floor_height_mm"), interpretation.get("floor_height_source"), project.get("floor_height") if confirmed_project else None),
        "slab_thickness": _pick(interpretation.get("slab_thickness_mm"), interpretation.get("slab_thickness_source"), project.get("slab_thickness") if confirmed_project else None),
    }
    missing = [key for key, item in records.items() if item["value"] is None]
    room_clear = []
    for room in interpretation.get("rooms") or []:
        if isinstance(room, dict) and room.get("ceiling_mm") is not None:
            room_clear.append({"room": room.get("name") or room.get("id"), "clear_height": room.get("ceiling_mm"), "source": "drawing_dimension"})
    return {
        "records": records,
        "room_clear_heights": room_clear,
        "missing": missing,
        "note": "房间净高不等于楼层层高，也不直接等于墙高。",
    }


def _pick(drawing_value, drawing_source, project_value) -> dict:
    if isinstance(project_value, (int, float)) and project_value > 0:
        return {"value": float(project_value), "source": "project_configuration"}
    if isinstance(drawing_value, (int, float)) and drawing_value > 0:
        source = drawing_source if drawing_source in {"drawing_dimension", "CAD_geometry", "manual_input", "project_configuration"} else "drawing_dimension"
        return {"value": float(drawing_value), "source": source}
    return {"value": None, "source": "unknown"}
