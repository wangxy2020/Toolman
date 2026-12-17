"""Build wall, opening, and room relations without merging rooms through a door."""

from __future__ import annotations

import math


def _near(a: list[float], b: list[float], snap: float) -> bool:
    return math.hypot(a[0] - b[0], a[1] - b[1]) <= snap


def _segment_distance(point: list[float], start: list[float], end: list[float]) -> float:
    dx, dy = end[0] - start[0], end[1] - start[1]
    length2 = dx * dx + dy * dy
    if length2 <= 1e-6:
        return math.hypot(point[0] - start[0], point[1] - start[1])
    t = max(0.0, min(1.0, ((point[0] - start[0]) * dx + (point[1] - start[1]) * dy) / length2))
    return math.hypot(point[0] - (start[0] + t * dx), point[1] - (start[1] + t * dy))


def build_topology(walls: list[dict], openings: list[dict], rooms: list[dict], snap_px: float = 8.0) -> dict:
    wall_connections = []
    unresolved = []
    for i, left in enumerate(walls):
        for right in walls[i + 1 :]:
            ends = [
                (left["start_point"], right["start_point"]),
                (left["start_point"], right["end_point"]),
                (left["end_point"], right["start_point"]),
                (left["end_point"], right["end_point"]),
            ]
            hit = next((pair for pair in ends if _near(pair[0], pair[1], snap_px)), None)
            if hit is None:
                # T or cross: an endpoint lands on the other centerline.
                t_hit = any(
                    _segment_distance(point, right["start_point"], right["end_point"]) <= snap_px
                    for point in (left["start_point"], left["end_point"])
                ) or any(
                    _segment_distance(point, left["start_point"], left["end_point"]) <= snap_px
                    for point in (right["start_point"], right["end_point"])
                )
                if not t_hit:
                    continue
                kind = "junction"
            else:
                kind = "endpoint"
            wall_connections.append(
                {
                    "wall_a": left["wall_id"],
                    "wall_b": right["wall_id"],
                    "kind": kind,
                    "confidence": 0.7 if kind == "endpoint" else 0.55,
                    "evidence": "endpoint_or_centerline_proximity",
                }
            )
            left.setdefault("connected_walls", []).append(right["wall_id"])
            right.setdefault("connected_walls", []).append(left["wall_id"])

    opening_connections = []
    for opening in openings:
        host = opening.get("host_wall_id")
        if not host:
            opening["host_status"] = "unhosted"
            opening["needs_confirmation"] = True
            unresolved.append({"kind": "opening_host", "opening_id": opening.get("opening_id"), "reason": "no_host_wall"})
            continue
        wall = next((item for item in walls if item.get("wall_id") == host), None)
        if wall is None:
            unresolved.append({"kind": "opening_host", "opening_id": opening.get("opening_id"), "reason": "host_missing"})
            continue
        wall.setdefault("connected_openings", []).append(opening.get("opening_id"))
        opening_connections.append({"opening_id": opening.get("opening_id"), "wall_id": host, "status": opening.get("host_status")})

    room_boundaries = []
    room_adjacency = []
    for room in rooms:
        polygon = room.get("polygon_px") or room.get("polygon") or []
        boundary = []
        for wall in walls:
            mid = [
                (wall["start_point"][0] + wall["end_point"][0]) / 2.0,
                (wall["start_point"][1] + wall["end_point"][1]) / 2.0,
            ]
            if any(_segment_distance(point, wall["start_point"], wall["end_point"]) <= float(wall.get("thickness_px") or 6) + 4 for point in polygon) or (
                polygon and min(_segment_distance(mid, polygon[i], polygon[(i + 1) % len(polygon)]) for i in range(len(polygon))) <= float(wall.get("thickness_px") or 6) + 6
            ):
                boundary.append(wall["wall_id"])
        room["boundary_walls"] = boundary
        room_boundaries.append({"room_id": room["id"], "walls": boundary})
        hosted = []
        for opening in openings:
            center = opening.get("center") or [0, 0]
            if polygon and min(_segment_distance(center[:2], polygon[i], polygon[(i + 1) % len(polygon)]) for i in range(len(polygon))) <= 12:
                hosted.append(opening.get("opening_id"))
                opening.setdefault("adjacent_rooms", [])
                if room["id"] not in opening["adjacent_rooms"]:
                    opening["adjacent_rooms"].append(room["id"])
        room["openings"] = hosted

    for i, left in enumerate(rooms):
        for right in rooms[i + 1 :]:
            shared_walls = sorted(set(left.get("boundary_walls") or []) & set(right.get("boundary_walls") or []))
            shared_openings = sorted(set(left.get("openings") or []) & set(right.get("openings") or []))
            if not shared_walls and not shared_openings:
                continue
            relation = "connected_by_opening" if shared_openings else "adjacent"
            room_adjacency.append(
                {
                    "room_a": left["id"],
                    "room_b": right["id"],
                    "relation": relation,
                    "shared_walls": shared_walls,
                    "shared_openings": shared_openings,
                    "same_room": False,
                }
            )
            left.setdefault("adjacent_rooms", []).append(right["id"])
            right.setdefault("adjacent_rooms", []).append(left["id"])

    isolated = [wall["wall_id"] for wall in walls if not wall.get("connected_walls")]
    for wall_id in isolated:
        unresolved.append({"kind": "isolated_wall", "wall_id": wall_id, "reason": "no_connected_wall"})

    nodes = (
        [{"id": wall["wall_id"], "kind": "wall"} for wall in walls]
        + [{"id": room["id"], "kind": "room"} for room in rooms]
        + [{"id": opening.get("opening_id"), "kind": "opening"} for opening in openings]
    )
    edges = (
        [{"from": item["wall_a"], "to": item["wall_b"], "kind": item["kind"]} for item in wall_connections]
        + [{"from": item["opening_id"], "to": item["wall_id"], "kind": "hosted"} for item in opening_connections]
        + [{"from": item["room_a"], "to": item["room_b"], "kind": item["relation"]} for item in room_adjacency]
    )
    return {
        "wall_connections": wall_connections,
        "room_adjacency": room_adjacency,
        "opening_connections": opening_connections,
        "room_boundaries": room_boundaries,
        "spatial_graph": {"nodes": nodes, "edges": edges},
        "unresolved_connections": unresolved,
    }
