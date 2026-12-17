"""Itemized geometry checks. A single score is not used to hide a blocker."""

from __future__ import annotations

import math


def _self_intersects(polygon: list) -> bool:
    def orient(a, b, c):
        return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])

    def crosses(a, b, c, d):
        return orient(a, b, c) * orient(a, b, d) < 0 and orient(c, d, a) * orient(c, d, b) < 0

    count = len(polygon)
    for i in range(count):
        a, b = polygon[i], polygon[(i + 1) % count]
        for j in range(i + 1, count):
            if abs(i - j) <= 1 or (i == 0 and j == count - 1):
                continue
            c, d = polygon[j], polygon[(j + 1) % count]
            if crosses(a, b, c, d):
                return True
    return False


def validate_geometry(walls: list[dict], openings: list[dict], rooms: list[dict], topology: dict, scale: dict | None = None) -> dict:
    wall_issues = []
    for wall in walls:
        length = float(wall.get("length_px") or 0)
        if length < 12:
            wall_issues.append({"code": "short_wall", "wall_id": wall.get("wall_id"), "severity": "warning", "message": "墙段过短"})
        thickness = wall.get("thickness_px")
        if thickness is not None and (thickness < 3 or thickness > 40):
            wall_issues.append({"code": "abnormal_thickness", "wall_id": wall.get("wall_id"), "severity": "warning", "message": "墙厚超出常见像素范围，待确认"})
        if wall.get("wall_type") == "structural_wall":
            wall_issues.append({"code": "structural_unconfirmed", "wall_id": wall.get("wall_id"), "severity": "blocker", "message": "承重属性缺少充分证据"})
    for i, left in enumerate(walls):
        for right in walls[i + 1 :]:
            if left.get("start_point") == right.get("start_point") and left.get("end_point") == right.get("end_point"):
                wall_issues.append({"code": "duplicate_wall", "wall_id": left.get("wall_id"), "severity": "warning", "message": "墙段重复"})

    opening_issues = []
    wall_ids = {wall.get("wall_id") for wall in walls}
    for opening in openings:
        if opening.get("host_wall_id") not in wall_ids or opening.get("host_status") != "hosted":
            opening_issues.append({"code": "unhosted_opening", "opening_id": opening.get("opening_id"), "severity": "review", "message": "门窗未关联到唯一宿主墙"})
        if opening.get("needs_confirmation") or opening.get("width_source") in {None, "estimated", "estimated_pixel", "estimated_mark_conflict"}:
            opening_issues.append({"code": "opening_needs_review", "opening_id": opening.get("opening_id"), "severity": "review", "message": "门窗尺寸或宿主仍待确认"})
        host = next((wall for wall in walls if wall.get("wall_id") == opening.get("host_wall_id")), None)
        if host and opening.get("width_px") and float(opening["width_px"]) > float(host.get("length_px") or 0) + 2:
            opening_issues.append({"code": "opening_wider_than_wall", "opening_id": opening.get("opening_id"), "severity": "blocker", "message": "洞口超出宿主墙长度"})

    room_issues = []
    seen = []
    for room in rooms:
        polygon = room.get("polygon_px") or room.get("polygon") or []
        if room.get("closure_status") != "closed" or len(polygon) < 3:
            room_issues.append({"code": "room_not_closed", "room_id": room.get("id"), "severity": "review", "message": "房间边界未可靠闭合"})
        elif _self_intersects(polygon):
            room_issues.append({"code": "room_self_intersects", "room_id": room.get("id"), "severity": "blocker", "message": "房间多边形自相交"})
        if float(room.get("area_px") or 0) <= 0:
            room_issues.append({"code": "room_area_invalid", "room_id": room.get("id"), "severity": "blocker", "message": "房间面积无效"})
        if not room.get("boundary_walls"):
            room_issues.append({"code": "room_without_walls", "room_id": room.get("id"), "severity": "review", "message": "房间边界缺少墙体支撑"})
        key = tuple(sorted((round(point[0], 1), round(point[1], 1)) for point in polygon))
        if key in seen:
            room_issues.append({"code": "duplicate_room", "room_id": room.get("id"), "severity": "warning", "message": "房间轮廓重复"})
        seen.append(key)
        if room.get("area_unit") == "m2" and not (isinstance(scale, dict) and scale.get("usable_for_engineering_mm")):
            room_issues.append({"code": "area_without_scale", "room_id": room.get("id"), "severity": "blocker", "message": "未校准尺度时不能输出平方米"})

    topology_issues = []
    unresolved = topology.get("unresolved_connections") or []
    if unresolved:
        topology_issues.append({"code": "unresolved_connections", "severity": "review", "count": len(unresolved), "message": "存在未解决连接"})
    for relation in topology.get("room_adjacency") or []:
        if relation.get("same_room"):
            topology_issues.append({"code": "rooms_merged_by_opening", "severity": "blocker", "message": "门洞不能把两个房间合成一个房间"})

    scale_ok = bool(isinstance(scale, dict) and scale.get("usable_for_engineering_mm"))
    blockers = [item for item in wall_issues + opening_issues + room_issues + topology_issues if item.get("severity") == "blocker"]
    reviews = [item for item in wall_issues + opening_issues + room_issues + topology_issues if item.get("severity") == "review"]
    if blockers or len(walls) < 4:
        status = "blocked"
    elif reviews or not scale_ok:
        status = "review_required" if reviews else "partial"
    elif rooms and all(room.get("closure_status") == "closed" for room in rooms):
        status = "ready"
    else:
        status = "partial"
    return {
        "walls": {"issues": wall_issues, "count": len(walls)},
        "openings": {"issues": opening_issues, "count": len(openings)},
        "rooms": {"issues": room_issues, "count": len(rooms)},
        "topology": {"issues": topology_issues, "unresolved": len(unresolved)},
        "scale": {"usable_for_engineering_mm": scale_ok, "units": "mm" if scale_ok else "px"},
        "modeling_status": status,
        "modeling_allowed": status == "ready" and scale_ok and not blockers,
        "blockers": blockers,
        "note": "分项输出，不用单一总分掩盖缺项。",
    }
