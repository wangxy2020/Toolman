"""Plan room floors from closed polygons. Do not invent slab extents."""

from __future__ import annotations


def plan_floors(rooms: list[dict], floor_id: str, slab_thickness: float | None) -> dict:
    planned = []
    omitted = []
    issues = []
    for room in rooms:
        boundary = room.get("polygon") or room.get("boundary") or room.get("footprint") or []
        closure = str(room.get("closure_status") or "")
        closed = len(boundary) >= 3 and closure in {"", "closed"}
        if not closed:
            omitted.append(
                {
                    "room_id": room.get("id") or room.get("room_id") or room.get("name"),
                    "name": room.get("name"),
                    "closure_status": closure or "boundary_missing",
                    "reason": "房间没有闭合边界，不生成房间实体",
                }
            )
            issues.append({"room_id": room.get("id") or room.get("name"), "reason": "房间没有闭合边界，不生成地面"})
            continue
        status = "ready" if slab_thickness else "incomplete"
        if slab_thickness is None:
            issues.append({"room_id": room.get("id") or room.get("name"), "reason": "楼板厚度未确认"})
        planned.append(
            {
                "room_id": room.get("id") or room.get("room_id"),
                "floor_id": floor_id,
                "boundary": boundary,
                "floor_area": room.get("area_m2") or room.get("area"),
                "ceiling_height": room.get("ceiling_mm") or room.get("ceiling_height"),
                "floor_component": "room_floor_finish",
                "ceiling_component": "room_ceiling" if room.get("ceiling_mm") or room.get("ceiling_height") else None,
                "wall_references": room.get("boundary_walls") or [],
                "modeling_status": status,
                "slab_role": "finish_on_structure",
                "layer": "01_结构",
                "thickness_mm": slab_thickness,
                "push_direction": "down",
            }
        )
    return {
        "rooms": planned,
        "omitted_rooms": omitted,
        "issues": issues,
        "slab_note": "房间地面是材质分区，不另造一块重叠楼板。没有边界的区域不扩展楼板。",
    }
