"""Apply only repairs that do not invent wall length, openings, or room edges."""

from __future__ import annotations

import math
from datetime import datetime, timezone


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _ends(wall: dict) -> tuple[list[float], list[float]] | None:
    path = wall.get("path") or []
    if len(path) < 2:
        return None
    return [float(path[0][0]), float(path[0][1])], [float(path[-1][0]), float(path[-1][1])]


def repair_building(fused: dict, snap: float = 8.0) -> dict:
    walls = [dict(wall) for wall in fused.get("walls") or []]
    openings = list(fused.get("openings") or [])
    rooms = [dict(room) for room in fused.get("rooms") or []]
    repairs = []
    opening_hosts = {opening.get("host_wall") or opening.get("host_wall_id") for opening in openings}

    for i, left in enumerate(walls):
        left_ends = _ends(left)
        if left_ends is None:
            continue
        for right in walls[i + 1 :]:
            right_ends = _ends(right)
            if right_ends is None:
                continue
            for li, left_point in enumerate(left_ends):
                for ri, right_point in enumerate(right_ends):
                    gap = math.hypot(left_point[0] - right_point[0], left_point[1] - right_point[1])
                    if gap <= 0 or gap > snap:
                        continue
                    if left.get("wall_id") in opening_hosts or right.get("wall_id") in opening_hosts:
                        repairs.append(
                            {
                                "object_id": left.get("wall_id"),
                                "repair_type": "endpoint_snap_skipped",
                                "repair_reason": "宿主墙上有洞口，不跨越洞口吸附",
                                "confidence": 0.9,
                                "auto_or_manual": "auto",
                                "timestamp": _now(),
                            }
                        )
                        continue
                    before = [list(left_point), list(right_point)]
                    mid = [(left_point[0] + right_point[0]) / 2.0, (left_point[1] + right_point[1]) / 2.0]
                    path = left.get("path") or []
                    other = right.get("path") or []
                    path[0 if li == 0 else -1] = [mid[0], mid[1], 0.0]
                    other[0 if ri == 0 else -1] = [mid[0], mid[1], 0.0]
                    left["path"] = path
                    right["path"] = other
                    repairs.append(
                        {
                            "object_id": left.get("wall_id"),
                            "repair_type": "endpoint_snap",
                            "before_geometry": before,
                            "after_geometry": mid,
                            "repair_reason": "端点间距小于吸附阈值",
                            "confidence": 0.7,
                            "auto_or_manual": "auto",
                            "timestamp": _now(),
                        }
                    )

    cleaned_rooms = []
    for room in rooms:
        polygon = room.get("polygon") or room.get("boundary") or room.get("footprint") or []
        cleaned = []
        for point in polygon:
            if not cleaned or cleaned[-1][:2] != point[:2]:
                cleaned.append(point)
        if len(cleaned) >= 2 and cleaned[0][:2] == cleaned[-1][:2]:
            cleaned = cleaned[:-1]
        if cleaned != polygon:
            repairs.append(
                {
                    "object_id": room.get("id") or room.get("room_id"),
                    "repair_type": "duplicate_vertex_cleanup",
                    "before_geometry": polygon,
                    "after_geometry": cleaned,
                    "repair_reason": "删除重复顶点，不改变房间边界走向",
                    "confidence": 0.8,
                    "auto_or_manual": "auto",
                    "timestamp": _now(),
                }
            )
        room["polygon"] = cleaned
        cleaned_rooms.append(room)

    opening_issues = []
    wall_ids = {wall.get("wall_id") for wall in walls}
    for opening in openings:
        host = opening.get("host_wall") or opening.get("host_wall_id")
        if host not in wall_ids:
            opening_issues.append({"opening_id": opening.get("opening_id"), "reason": "宿主墙不存在，不自动改挂"})
        if opening.get("width") is None:
            opening_issues.append({"opening_id": opening.get("opening_id"), "reason": "洞口宽度未知，不使用常见尺寸替换"})

    return {
        "walls": walls,
        "openings": openings,
        "rooms": cleaned_rooms,
        "objects": fused.get("objects") or [],
        "repairs": repairs,
        "opening_issues": opening_issues,
        "original_preserved": True,
    }
