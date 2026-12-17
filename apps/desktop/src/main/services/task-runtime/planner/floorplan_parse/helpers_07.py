from __future__ import annotations

import re
from .constants import *

from .helpers_06 import _match_point_item
from .helpers_06 import _match_wall
from .helpers_06 import _nearest_wall
from .helpers_05 import _point3
from .helpers_04 import _polygon_centroid
from .helpers_05 import _xy
from .helpers_02 import entity_display_name

def apply_interpretation_corrections(interpretation: dict, corrections: list) -> list:
    """Replay recorded corrections on a fresh parse; geometry edits are matched by position, not id."""
    walls = interpretation.setdefault("walls", [])
    openings = interpretation.setdefault("openings", [])
    zones = interpretation.setdefault("ceiling_zones", [])
    results = []
    for correction in corrections:
        op = str(correction.get("op") or "")
        match = correction.get("match") if isinstance(correction.get("match"), dict) else {}
        values = correction.get("values") if isinstance(correction.get("values"), dict) else {}
        status = "applied"
        if op == "add_wall":
            path = values.get("path")
            if not (isinstance(path, list) and len(path) >= 2 and _xy(path[0]) and _xy(path[-1])):
                status = "invalid"
            elif _match_wall(walls, {"near": path}):
                status = "already_present"
            else:
                next_id = max((int(m.group(1)) for w in walls if (m := re.match(r"wall_(\d+)$", str(w.get("wall_id"))))), default=0) + 1
                wall = {
                    "wall_id": f"wall_{next_id:03d}",
                    "path": [[*_xy(path[0]), 0.0], [*_xy(path[-1]), 0.0]],
                    "thickness": float(values.get("thickness") or 120.0),
                    "layer": "Walls",
                    "confidence": 0.9,
                    "thickness_source": "correction",
                    "origin": "agent_correction",
                }
                if isinstance(values.get("height"), (int, float)):
                    wall["height"] = float(values["height"])
                wall["name"] = entity_display_name(wall["wall_id"])
                walls.append(wall)
        elif op in {"set_wall", "remove_wall"}:
            wall = _match_wall(walls, match)
            if wall is None:
                status = "not_found"
            elif op == "remove_wall":
                walls.remove(wall)
                for opening in [o for o in openings if o.get("host_wall") == wall.get("wall_id")]:
                    openings.remove(opening)
            else:
                for key in ("thickness", "height"):
                    if isinstance(values.get(key), (int, float)):
                        wall[key] = float(values[key])
                path = values.get("path")
                if isinstance(path, list) and len(path) >= 2 and _xy(path[0]) and _xy(path[-1]):
                    wall["path"] = [[*_xy(path[0]), 0.0], [*_xy(path[-1]), 0.0]]
                wall["origin"] = "agent_correction"
        elif op in {"set_opening", "remove_opening"}:
            opening = _match_point_item(openings, match, "center", "opening_id")
            if opening is None:
                status = "not_found"
            elif op == "remove_opening":
                openings.remove(opening)
            else:
                for key in ("width", "height", "sill_height", "offset"):
                    if isinstance(values.get(key), (int, float)):
                        opening[key] = float(values[key])
                opening["needs_confirmation"] = False
                opening["origin"] = "agent_correction"
        elif op in {"set_ceiling_zone", "remove_ceiling_zone"}:
            zone = _match_point_item(zones, match, "label_point", "id")
            if zone is None:
                status = "not_found"
            elif op == "remove_ceiling_zone":
                zones.remove(zone)
            else:
                if isinstance(values.get("bottom_mm"), (int, float)):
                    zone["bottom_mm"] = float(values["bottom_mm"])
                    zone["height_source"] = "correction"
                    zone["needs_confirmation"] = False
                if isinstance(values.get("polygon"), list):
                    zone["polygon"] = values["polygon"]
        elif op == "add_ceiling_zone":
            polygon = values.get("polygon")
            label = _xy(values.get("label_point")) or (
                _polygon_centroid(polygon) if isinstance(polygon, list) and len(polygon) >= 3 else None
            )
            if label is None or not isinstance(values.get("bottom_mm"), (int, float)):
                status = "invalid"
            else:
                zones.append(
                    {
                        "id": f"ceiling_{len(zones) + 1:03d}",
                        "kind": str(values.get("kind") or ("drop_ceiling" if polygon else "room_ceiling")),
                        "polygon": polygon if isinstance(polygon, list) else None,
                        "label_point": [round(label[0], 1), round(label[1], 1)],
                        "room": values.get("room"),
                        "bottom_mm": float(values["bottom_mm"]),
                        "height_source": "correction",
                        "needs_confirmation": False,
                    }
                )
        elif op == "add_room":
            name = str(values.get("name") or "").strip()
            polygon = values.get("polygon") or values.get("footprint")
            label = _xy(values.get("label_point")) or (
                _polygon_centroid(polygon) if isinstance(polygon, list) and len(polygon) >= 3 else None
            )
            if not name or label is None:
                status = "invalid"
            else:
                rooms = interpretation.setdefault("rooms", [])
                room = {
                    "id": f"room_{len(rooms) + 1:03d}",
                    "name": name,
                    "label_point": [round(label[0], 1), round(label[1], 1)],
                    "origin": "agent_correction",
                }
                if isinstance(polygon, list) and len(polygon) >= 3:
                    room["polygon"] = polygon
                if isinstance(values.get("area_m2"), (int, float)):
                    room["area_m2"] = float(values["area_m2"])
                if isinstance(values.get("ceiling_mm"), (int, float)):
                    room["ceiling_mm"] = float(values["ceiling_mm"])
                rooms.append(room)
        elif op == "add_opening":
            opening_type = str(values.get("type") or "door").strip().lower()
            center = _xy(values.get("center")) or _xy(values.get("near"))
            path = values.get("path")
            if center is None and isinstance(path, list) and len(path) >= 2 and _xy(path[0]) and _xy(path[-1]):
                a, b = _xy(path[0]), _xy(path[-1])
                center = ((a[0] + b[0]) / 2.0, (a[1] + b[1]) / 2.0)
            width = values.get("width")
            if center is None or not isinstance(width, (int, float)) or float(width) <= 0:
                status = "invalid"
            else:
                host = _match_wall(walls, {"near": path}) if isinstance(path, list) else None
                if host is None:
                    host = _nearest_wall(walls, center)
                opening = {
                    "opening_id": f"{opening_type}_{len(openings) + 1:03d}",
                    "type": opening_type if opening_type in {"door", "window", "opening"} else "door",
                    "width": float(width),
                    "height": float(values["height"]) if isinstance(values.get("height"), (int, float)) else None,
                    "sill_height": float(values["sill_height"]) if isinstance(values.get("sill_height"), (int, float)) else None,
                    "center": [round(center[0], 1), round(center[1], 1), 0.0],
                    "origin": "agent_correction",
                    "needs_confirmation": False,
                }
                if host is not None:
                    opening["host_wall"] = host.get("wall_id")
                    opening["host_status"] = "hosted"
                openings.append(opening)
        elif op == "add_furniture":
            name = str(values.get("name") or "").strip()
            center = _xy(values.get("center")) or _xy(values.get("near"))
            if not name or center is None:
                status = "invalid"
            else:
                furniture = interpretation.setdefault("furniture", [])
                item = {
                    "id": f"furn_{len(furniture) + 1:03d}",
                    "name": name,
                    "x": round(center[0], 1),
                    "y": round(center[1], 1),
                    "origin": "agent_correction",
                    "source": "vision",
                }
                for key in ("width_mm", "depth_mm", "height_mm", "rotation_deg"):
                    if isinstance(values.get(key), (int, float)):
                        item[key] = float(values[key])
                if isinstance(values.get("room"), str) and values.get("room").strip():
                    item["nearest_room"] = values["room"].strip()
                furniture.append(item)
        elif op == "set_story":
            height = values.get("height") or values.get("height_mm")
            if not isinstance(height, (int, float)) or float(height) <= 0:
                status = "invalid"
            else:
                interpretation["height_mm"] = float(height)
                for wall in walls:
                    wall["height"] = float(height)
        elif op == "accept_issue":
            status = "deferred"
        else:
            status = "unknown_op"
        results.append({"id": correction.get("id"), "op": op, "status": status})
    return results

def ensure_raster_space_candidates(interpretation: dict) -> None:
    """Give raster vision geometry at least one importable space candidate."""
    rooms = interpretation.get("rooms") if isinstance(interpretation.get("rooms"), list) else []
    candidates = []
    for index, room in enumerate(rooms):
        if not isinstance(room, dict):
            continue
        polygon = room.get("polygon") or room.get("footprint")
        footprint = [_point3(point) for point in polygon] if isinstance(polygon, list) else []
        if len(footprint) < 3 or any(point is None for point in footprint):
            continue
        candidates.append(
            {
                "id": f"import_001_space_candidate_{index + 1:03d}",
                "space_id": f"import_001_space_{index + 1:03d}",
                "type": "other",
                "name": room.get("name"),
                "confidence": 0.62,
                "footprint": footprint,
                "label_anchor": room.get("label_point"),
                "source": {"kind": "raster_vision", "assumptions": ["房间轮廓来自看图修正。"]},
            }
        )
    if not candidates:
        walls = interpretation.get("walls") if isinstance(interpretation.get("walls"), list) else []
        xs: list[float] = []
        ys: list[float] = []
        pad = 0.0
        for wall in walls:
            if not isinstance(wall, dict):
                continue
            pad = max(pad, float(wall.get("thickness") or 0.0) / 2.0)
            for point in wall.get("path") or []:
                xy = _xy(point)
                if xy:
                    xs.append(xy[0])
                    ys.append(xy[1])
        if xs and ys:
            min_x, max_x = min(xs) - pad, max(xs) + pad
            min_y, max_y = min(ys) - pad, max(ys) + pad
            if max_x - min_x >= 100 and max_y - min_y >= 100:
                candidates.append(
                    {
                        "id": "import_001_space_candidate",
                        "space_id": "import_001_space_001",
                        "type": "other",
                        "confidence": 0.45,
                        "footprint": [
                            [min_x, min_y, 0.0],
                            [max_x, min_y, 0.0],
                            [max_x, max_y, 0.0],
                            [min_x, max_y, 0.0],
                        ],
                        "source": {
                            "kind": "raster_vision",
                            "assumptions": ["房间轮廓尚未写全，先用本次墙段外包范围生成可导入空间。"],
                        },
                    }
                )
    if candidates:
        interpretation["space_candidates"] = candidates

