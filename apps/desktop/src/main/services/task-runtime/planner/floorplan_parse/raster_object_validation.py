"""Object checks that allow normal contact, such as furniture against a wall."""

from __future__ import annotations

import math


def _overlap(a: list[float], b: list[float]) -> float:
    x0, y0 = max(a[0], b[0]), max(a[1], b[1])
    x1, y1 = min(a[2], b[2]), min(a[3], b[3])
    if x1 <= x0 or y1 <= y0:
        return 0.0
    inter = (x1 - x0) * (y1 - y0)
    area = max((a[2] - a[0]) * (a[3] - a[1]), 1.0)
    return inter / area


def validate_objects(objects: list[dict], walls: list[dict], openings: list[dict], rooms: list[dict]) -> dict:
    issues = []
    for item in objects:
        if item.get("geometry_type") in {None, "unknown", "unresolved", "insert_point_only"}:
            issues.append({"code": "geometry_incomplete", "object_id": item.get("object_id"), "severity": "review"})
        if item.get("object_type") == "unknown_object":
            issues.append({"code": "type_unknown", "object_id": item.get("object_id"), "severity": "review"})
        if item.get("room_association") in {"unresolved", "ambiguous", "crosses_rooms"}:
            issues.append({"code": "room_unresolved", "object_id": item.get("object_id"), "severity": "review", "status": item.get("room_association")})
        if item.get("height") is None:
            issues.append({"code": "height_unknown", "object_id": item.get("object_id"), "severity": "info"})
        if item.get("dimension_source") in {"symbol_estimation", "unknown"}:
            issues.append({"code": "dimension_estimated", "object_id": item.get("object_id"), "severity": "review"})
        width = item.get("width_px") or item.get("width")
        if isinstance(width, (int, float)) and (width < 4 or width > 20000):
            issues.append({"code": "size_abnormal", "object_id": item.get("object_id"), "severity": "review"})
        rotation = item.get("rotation")
        if isinstance(rotation, (int, float)) and not -180 <= rotation <= 180:
            issues.append({"code": "rotation_abnormal", "object_id": item.get("object_id"), "severity": "review"})
        if item.get("wall_id") and item.get("object_category") == "furniture":
            issues.append({"code": "against_wall", "object_id": item.get("object_id"), "severity": "info", "message": "家具靠墙，不直接判为冲突"})
        center = item.get("center") or []
        for opening in openings or []:
            other = opening.get("center") or []
            if len(center) >= 2 and len(other) >= 2 and math.hypot(center[0] - other[0], center[1] - other[1]) < 8:
                issues.append({"code": "opening_overlap", "object_id": item.get("object_id"), "severity": "review"})
        if rooms and item.get("room_id") is None and item.get("room_association") == "unresolved":
            issues.append({"code": "outside_rooms", "object_id": item.get("object_id"), "severity": "review"})
    for i, left in enumerate(objects):
        for right in objects[i + 1 :]:
            if not left.get("bbox") or not right.get("bbox"):
                continue
            ratio = max(_overlap(left["bbox"], right["bbox"]), _overlap(right["bbox"], left["bbox"]))
            if ratio < 0.65:
                continue
            same = left.get("object_type") == right.get("object_type")
            issues.append(
                {
                    "code": "duplicate_or_overlap",
                    "object_id": left.get("object_id"),
                    "other_id": right.get("object_id"),
                    "severity": "review" if same else "info",
                    "overlap": round(ratio, 3),
                }
            )
    reviews = [item for item in issues if item.get("severity") == "review"]
    return {
        "issues": issues,
        "review_count": len(reviews),
        "object_count": len(objects),
        "modeling_ready": False if reviews or not objects else True,
        "note": "靠墙和柜内设备相交不自动判错。",
    }
