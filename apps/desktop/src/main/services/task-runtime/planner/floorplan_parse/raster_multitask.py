"""Fill CubiCasa5K-style room, wall, and icon heads from raster geometry."""

from __future__ import annotations

from .floorplan_classes import CUBICASA_ICON_CLASSES, CUBICASA_ROOM_CLASSES, cubicasa_icon_class, cubicasa_room_class


def _junctions(walls: list[dict], tolerance: float = 8.0) -> list[dict]:
    points = []
    for wall in walls:
        for key in ("start_point", "end_point"):
            point = wall.get(key)
            if isinstance(point, list) and len(point) >= 2:
                points.append((float(point[0]), float(point[1])))
    clusters: list[list[tuple[float, float]]] = []
    for point in points:
        placed = False
        for cluster in clusters:
            cx = sum(item[0] for item in cluster) / len(cluster)
            cy = sum(item[1] for item in cluster) / len(cluster)
            if (point[0] - cx) ** 2 + (point[1] - cy) ** 2 <= tolerance * tolerance:
                cluster.append(point)
                placed = True
                break
        if not placed:
            clusters.append([point])
    junctions = []
    for index, cluster in enumerate(clusters, start=1):
        if len(cluster) < 2:
            continue
        junctions.append(
            {
                "junction_id": f"junction_{index:03d}",
                "degree": len(cluster),
                "point": [
                    round(sum(item[0] for item in cluster) / len(cluster), 2),
                    round(sum(item[1] for item in cluster) / len(cluster), 2),
                ],
            }
        )
    return junctions


def build_cubicasa_heads(geometry: dict | None, objects: dict | None) -> dict:
    geometry = geometry if isinstance(geometry, dict) else {}
    objects = objects if isinstance(objects, dict) else {}
    walls = [wall for wall in geometry.get("walls") or [] if isinstance(wall, dict)]
    rooms = []
    for room in geometry.get("rooms") or []:
        if not isinstance(room, dict):
            continue
        name = str(room.get("name") or room.get("label") or "")
        rooms.append(
            {
                "room_id": room.get("room_id") or room.get("id"),
                "name": name or None,
                "room_class": cubicasa_room_class(name),
                "polygon": room.get("polygon") or room.get("footprint") or [],
            }
        )
    icons = []
    for opening in geometry.get("openings") or []:
        if not isinstance(opening, dict):
            continue
        kind = str(opening.get("type") or opening.get("kind") or "")
        icon = "Window" if "窗" in kind or "window" in kind.lower() else "Door"
        icons.append(
            {
                "icon_class": icon,
                "source": "opening",
                "bbox": opening.get("bbox"),
                "center": opening.get("center") or opening.get("point"),
            }
        )
    for item in objects.get("objects") or []:
        if not isinstance(item, dict):
            continue
        icons.append(
            {
                "icon_class": cubicasa_icon_class(str(item.get("object_type") or "")),
                "source": "object",
                "object_type": item.get("object_type"),
                "bbox": item.get("bbox"),
                "center": item.get("center"),
            }
        )
    return {
        "task": "cubicasa_multitask",
        "weights_status": "not_bundled",
        "heads": {
            "junctions": _junctions(walls),
            "rooms": rooms,
            "icons": icons,
            "walls": [
                {
                    "wall_id": wall.get("wall_id") or wall.get("id"),
                    "room_class": "Wall",
                    "start_point": wall.get("start_point"),
                    "end_point": wall.get("end_point"),
                    "thickness_px": wall.get("thickness_px"),
                }
                for wall in walls
            ],
        },
        "room_classes": list(CUBICASA_ROOM_CLASSES),
        "icon_classes": list(CUBICASA_ICON_CLASSES),
        "counts": {
            "walls": len(walls),
            "rooms": len(rooms),
            "icons": len(icons),
            "junctions": len(_junctions(walls)),
        },
        "note": "按 CubiCasa5K 的多任务输出分成墙、房间、图标和墙角。内容来自现有光栅几何和文字。模型权重是非商业许可，没有打包进程序。",
    }
