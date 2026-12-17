"""Build CAD objects from block geometry and fuse them with raster candidates."""

from __future__ import annotations

import math

from .raster_object_catalog import classify_label


def _points_of(geometry: dict) -> list[list[float]]:
    points = []
    if not isinstance(geometry, dict):
        return points
    for key in ("start", "end", "center", "insert"):
        value = geometry.get(key)
        if isinstance(value, list) and len(value) >= 2:
            points.append([float(value[0]), float(value[1])])
    for key in ("vertices", "samples"):
        for value in geometry.get(key) or []:
            if isinstance(value, list) and len(value) >= 2:
                points.append([float(value[0]), float(value[1])])
    return points


def cad_objects_from_graph(cad_graph: dict | None) -> list[dict]:
    if not isinstance(cad_graph, dict):
        return []
    entities = [item for item in cad_graph.get("entities") or [] if isinstance(item, dict)]
    objects = []
    inserts = [item for item in entities if item.get("entity_type") == "INSERT"]
    assigned: dict[int, list] = {index: [] for index in range(len(inserts))}
    for child in entities:
        path = child.get("block_path") or []
        if not path or child.get("entity_type") == "INSERT":
            continue
        candidates = []
        child_points = _points_of(child.get("geometry") or {})
        if not child_points:
            continue
        cx = sum(point[0] for point in child_points) / len(child_points)
        cy = sum(point[1] for point in child_points) / len(child_points)
        for index, insert in enumerate(inserts):
            name = str((insert.get("geometry") or {}).get("name") or "")
            expected = list(insert.get("block_path") or []) + [name]
            if path[: len(expected)] != expected:
                continue
            point = (insert.get("geometry") or {}).get("insert")
            if not isinstance(point, list) or len(point) < 2:
                continue
            candidates.append((math.hypot(cx - float(point[0]), cy - float(point[1])), index))
        if candidates:
            candidates.sort()
            assigned[candidates[0][1]].append(child)
    for index, insert in enumerate(inserts, start=1):
        name = str((insert.get("geometry") or {}).get("name") or "")
        path = list(insert.get("block_path") or []) + [name]
        children = assigned[index - 1]
        points = []
        for child in children:
            points.extend(_points_of(child.get("geometry") or {}))
        insert_point = (insert.get("geometry") or {}).get("insert")
        classified = classify_label(name) or classify_label(str(insert.get("layer") or ""))
        if points:
            xs = [point[0] for point in points]
            ys = [point[1] for point in points]
            bbox = [min(xs), min(ys), max(xs), max(ys)]
            center = [(bbox[0] + bbox[2]) / 2.0, (bbox[1] + bbox[3]) / 2.0]
            geometry_type = "polygon"
            geometry = {"points": [[bbox[0], bbox[1]], [bbox[2], bbox[1]], [bbox[2], bbox[3]], [bbox[0], bbox[3]]]}
            estimated = True
            # Child samples give an extent. The rectangle is the measured extent, not a symbol guess.
            dimension_source = "cad_geometry"
        else:
            center = [float(insert_point[0]), float(insert_point[1])] if isinstance(insert_point, list) and len(insert_point) >= 2 else None
            bbox = None
            geometry_type = "insert_point_only"
            geometry = {"insert": insert_point}
            estimated = True
            dimension_source = "unknown"
        objects.append(
            {
                "id": f"cad_obj_{index:03d}",
                "object_id": f"cad_obj_{index:03d}",
                "object_type": classified[0] if classified else "unknown_object",
                "object_category": classified[1] if classified else "unknown",
                "object_name": name or None,
                "geometry_type": geometry_type,
                "geometry": geometry,
                "bbox": bbox,
                "center": center,
                "width": None if not bbox else round(abs(bbox[2] - bbox[0]), 1),
                "depth": None if not bbox else round(abs(bbox[3] - bbox[1]), 1),
                "height": None,
                "rotation": None,
                "elevation": None,
                "room_id": None,
                "wall_id": None,
                "mounting_type": "unknown",
                "confidence": 0.74 if points and classified else 0.4,
                "recognition_method": "cad_insert_block",
                "dimension_source": dimension_source,
                "source": "cad_vector",
                "provenance": {
                    "block_name": name,
                    "layer": insert.get("layer"),
                    "block_path": path,
                    "child_count": len(children),
                    "insert": insert_point,
                    "extent_is_axis_aligned": True,
                },
                "manually_verified": False,
                "modeling_status": "review_required",
                "units": "cad",
                "needs_confirmation": not points or classified is None,
                "estimated_size": estimated and not points,
            }
        )
    for item in entities:
        if item.get("entity_type") == "HATCH" and item.get("parse_status") == "unsupported":
            objects.append(
                {
                    "id": f"cad_hatch_{item.get('entity_id')}",
                    "object_id": f"cad_hatch_{item.get('entity_id')}",
                    "object_type": "unknown_object",
                    "object_category": "unknown",
                    "object_name": None,
                    "geometry_type": "unresolved",
                    "geometry": {},
                    "bbox": None,
                    "center": None,
                    "width": None,
                    "depth": None,
                    "height": None,
                    "rotation": None,
                    "room_id": None,
                    "confidence": 0.2,
                    "recognition_method": "cad_hatch",
                    "dimension_source": "unknown",
                    "source": "cad_vector",
                    "provenance": {"entity_id": item.get("entity_id"), "reason": "HATCH 边界未展开"},
                    "manually_verified": False,
                    "modeling_status": "review_required",
                    "needs_confirmation": True,
                }
            )
    return objects


def fuse_objects(cad_objects: list[dict], raster_objects: list[dict]) -> dict:
    kept = list(cad_objects)
    supplements = []
    conflicts = []
    for raster in raster_objects:
        center = raster.get("center")
        matched = None
        if isinstance(center, list) and len(center) >= 2:
            for cad in cad_objects:
                other = cad.get("center")
                if isinstance(other, list) and len(other) >= 2 and math.hypot(center[0] - other[0], center[1] - other[1]) <= 40:
                    matched = cad
                    break
        if matched is None:
            supplements.append(raster)
            continue
        conflict = {
            "cad_id": matched.get("object_id"),
            "raster_id": raster.get("object_id"),
            "kept": "cad_vector",
            "type_conflict": matched.get("object_type") != raster.get("object_type"),
            "size_conflict": None,
        }
        if matched.get("width") and raster.get("width") and abs(float(matched["width"]) - float(raster["width"])) > 50:
            conflict["size_conflict"] = {"cad": matched.get("width"), "raster": raster.get("width")}
        conflicts.append(conflict)
        matched.setdefault("alternate_sources", []).append(
            {"source": "raster_vision", "object_id": raster.get("object_id"), "object_type": raster.get("object_type")}
        )
    return {
        "objects": kept + supplements,
        "conflicts": conflicts,
        "note": "无法确认是同一对象时保留双方，不强制合并。CAD 几何优先。",
    }
