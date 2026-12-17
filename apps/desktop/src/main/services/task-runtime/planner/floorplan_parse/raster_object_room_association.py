"""Associate objects to rooms by polygon containment. Nearest room name is not enough."""

from __future__ import annotations


def _inside(x: float, y: float, polygon: list) -> bool:
    if not isinstance(polygon, list) or len(polygon) < 3:
        return False
    hit = False
    j = len(polygon) - 1
    for i, point in enumerate(polygon):
        xi, yi = float(point[0]), float(point[1])
        xj, yj = float(polygon[j][0]), float(polygon[j][1])
        if (yi > y) != (yj > y) and x < (xj - xi) * (y - yi) / ((yj - yi) or 1e-9) + xi:
            hit = not hit
        j = i
    return hit


def _reliable_rooms(rooms: list[dict]) -> list[dict]:
    reliable = []
    for room in rooms or []:
        if not isinstance(room, dict):
            continue
        polygon = room.get("polygon_px") or room.get("polygon")
        if room.get("closure_status") not in {None, "closed"}:
            continue
        if isinstance(polygon, list) and len(polygon) >= 3:
            reliable.append({**room, "_polygon": polygon})
    return reliable


def associate_rooms(objects: list[dict], rooms: list[dict], walls: list[dict] | None = None) -> list[dict]:
    reliable = _reliable_rooms(rooms)
    for item in objects:
        center = item.get("center") or []
        item["room_association"] = "unresolved"
        item["room_id"] = None
        if len(center) < 2 or not reliable:
            item["room_association"] = "unresolved"
            item["needs_confirmation"] = True
            continue
        hosts = [room for room in reliable if _inside(float(center[0]), float(center[1]), room["_polygon"])]
        bbox = item.get("bbox") or []
        crossed = []
        if len(bbox) == 4:
            corners = [(bbox[0], bbox[1]), (bbox[2], bbox[1]), (bbox[2], bbox[3]), (bbox[0], bbox[3])]
            for room in reliable:
                if any(_inside(x, y, room["_polygon"]) for x, y in corners):
                    crossed.append(room)
        if len(hosts) == 1 and len({room.get("id") for room in crossed}) <= 1:
            item["room_id"] = hosts[0].get("id")
            item["room_association"] = "inside"
        elif len(hosts) == 1 and len(crossed) > 1:
            item["room_id"] = hosts[0].get("id")
            item["room_association"] = "crosses_rooms"
            item["crossed_room_ids"] = [room.get("id") for room in crossed]
            item["needs_confirmation"] = True
        elif len(hosts) > 1:
            item["room_association"] = "ambiguous"
            item["needs_confirmation"] = True
        else:
            item["room_association"] = "unresolved"
            item["needs_confirmation"] = True
        if walls:
            item["wall_id"] = _near_wall(center, walls)
    return objects


def _near_wall(center: list[float], walls: list[dict]) -> str | None:
    best = None
    for wall in walls:
        start, end = wall.get("start_point"), wall.get("end_point")
        if not start or not end:
            continue
        dx, dy = end[0] - start[0], end[1] - start[1]
        length2 = dx * dx + dy * dy
        if length2 <= 1e-6:
            continue
        t = max(0.0, min(1.0, ((center[0] - start[0]) * dx + (center[1] - start[1]) * dy) / length2))
        dist = ((center[0] - (start[0] + t * dx)) ** 2 + (center[1] - (start[1] + t * dy)) ** 2) ** 0.5
        reach = float(wall.get("thickness_px") or 8) + 12
        if dist <= reach and (best is None or dist < best[0]):
            best = (dist, wall.get("wall_id"))
    return None if best is None else best[1]
