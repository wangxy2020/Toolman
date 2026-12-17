"""Five-part building quality gate. One score cannot hide a blocked item."""

from __future__ import annotations


def _self_intersects(polygon: list) -> bool:
    def orient(a, b, c):
        return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])

    count = len(polygon)
    for i in range(count):
        a, b = polygon[i], polygon[(i + 1) % count]
        for j in range(i + 1, count):
            if abs(i - j) <= 1 or {i, j} == {0, count - 1}:
                continue
            c, d = polygon[j], polygon[(j + 1) % count]
            if orient(a, b, c) * orient(a, b, d) < 0 and orient(c, d, a) * orient(c, d, b) < 0:
                return True
    return False


def assess_building_quality(model: dict) -> dict:
    frame = model.get("coordinate_system") or {}
    floor = (model.get("floors") or [{}])[0]
    walls = floor.get("walls") or []
    openings = floor.get("openings") or []
    rooms = floor.get("rooms") or []
    omitted_rooms = floor.get("omitted_rooms") or []
    objects = floor.get("objects") or []
    geometry = []
    dimensions = []
    topology = []
    provenance = []
    usability = []

    if frame.get("units") != "mm" or not frame.get("sketchUp_ready"):
        geometry.append({"code": "coordinate_not_engineering", "severity": "blocker", "message": frame.get("reason") or "坐标系不是工程毫米"})
    for wall in walls:
        if not wall.get("centerline") or wall.get("thickness") is None:
            geometry.append({"code": "wall_geometry_incomplete", "severity": "blocker", "wall_id": wall.get("wall_id")})
        if wall.get("height") is None:
            dimensions.append({"code": "wall_height_unknown", "severity": "review", "wall_id": wall.get("wall_id")})
    for room in omitted_rooms:
        geometry.append({"code": "room_boundary_missing", "severity": "review", "room_id": room.get("room_id")})
    for room in rooms:
        boundary = room.get("boundary") or []
        if len(boundary) < 3:
            geometry.append({"code": "room_boundary_missing", "severity": "review", "room_id": room.get("room_id")})
        elif _self_intersects(boundary):
            geometry.append({"code": "room_self_intersects", "severity": "blocker", "room_id": room.get("room_id")})
        if not room.get("wall_references"):
            topology.append({"code": "room_without_wall_support", "severity": "review", "room_id": room.get("room_id")})
    wall_ids = {wall.get("wall_id") for wall in walls}
    for opening in openings:
        if opening.get("host_wall_id") not in wall_ids:
            topology.append({"code": "opening_unhosted", "severity": "review", "opening_id": opening.get("opening_id")})
        if opening.get("width") is None or opening.get("height") is None:
            dimensions.append({"code": "opening_size_unknown", "severity": "review", "opening_id": opening.get("opening_id")})
    if floor.get("floor_height") is None:
        dimensions.append({"code": "floor_height_unknown", "severity": "review"})
        usability.append({"code": "floor_height_missing", "severity": "review"})
    for item in objects:
        if (item.get("dimensions") or {}).get("height") is None:
            dimensions.append({"code": "object_height_unknown", "severity": "review", "object_id": item.get("object_id")})
        if item.get("room_id") is None:
            topology.append({"code": "object_room_unresolved", "severity": "review", "object_id": item.get("object_id")})
        if not item.get("source"):
            provenance.append({"code": "object_source_missing", "severity": "review", "object_id": item.get("object_id")})
    if model.get("conflicts"):
        provenance.append({"code": "source_conflict", "severity": "review", "count": len(model.get("conflicts") or [])})
    if len(walls) < 4:
        usability.append({"code": "walls_insufficient", "severity": "blocker"})
    if omitted_rooms or not rooms or any(len(room.get("boundary") or []) < 3 for room in rooms):
        usability.append({"code": "room_boundary_incomplete", "severity": "review"})

    groups = {
        "geometry_quality": geometry,
        "dimension_quality": dimensions,
        "topology_quality": topology,
        "source_completeness": provenance,
        "modeling_usability": usability,
    }
    blockers = [item for items in groups.values() for item in items if item.get("severity") == "blocker"]
    reviews = [item for items in groups.values() for item in items if item.get("severity") == "review"]
    if blockers:
        status = "blocked"
    elif reviews:
        status = "review_required"
    elif walls and rooms:
        status = "ready"
    else:
        status = "partial"
    if status == "ready" and (not openings and walls):
        status = "partial"
    return {
        **groups,
        "component_quality": [],
        "unresolved_issues": blockers + reviews,
        "validation_status": status,
        "modeling_allowed": status == "ready",
        "note": "分项输出。墙体数量不能单独决定可否建模。",
    }
