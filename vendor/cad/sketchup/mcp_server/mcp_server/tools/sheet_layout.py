"""Merge per-sheet layout candidates into the authoritative design_model.

Walls stay the shell authority. Furniture, lighting, and MEP are aligned onto
that shell, stored with provenance, and kept preview-only until a later stage
binds real library components.
"""

from __future__ import annotations

import math
import re
from datetime import datetime, timezone
from typing import Any

from mcp_server.resources.design_model_domains import (
    merge_ceiling_into_design_model,
    merge_elevations_into_design_model,
)

_PLAN_MARGIN_MM = 800.0
_LAYOUT_STATUSES = {"candidate", "needs_alignment", "confirmed"}


def utc_now() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


def _num(value: Any) -> float | None:
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(number):
        return None
    return number


def _xy(item: dict[str, Any]) -> tuple[float, float] | None:
    x = _num(item.get("x_local", item.get("x")))
    y = _num(item.get("y_local", item.get("y")))
    if x is None or y is None:
        return None
    return x, y


def wall_bbox(walls: dict[str, Any]) -> tuple[float, float, float, float] | None:
    xs: list[float] = []
    ys: list[float] = []
    if not isinstance(walls, dict):
        return None
    for wall in walls.values():
        if not isinstance(wall, dict):
            continue
        path = wall.get("path")
        if not isinstance(path, list):
            continue
        for point in path:
            if not isinstance(point, (list, tuple)) or len(point) < 2:
                continue
            x, y = _num(point[0]), _num(point[1])
            if x is None or y is None:
                continue
            xs.append(x)
            ys.append(y)
    if not xs or not ys:
        return None
    return min(xs), min(ys), max(xs), max(ys)


def _inside_bbox(
    point: tuple[float, float],
    bbox: tuple[float, float, float, float],
    margin: float = _PLAN_MARGIN_MM,
) -> bool:
    min_x, min_y, max_x, max_y = bbox
    return (
        min_x - margin <= point[0] <= max_x + margin
        and min_y - margin <= point[1] <= max_y + margin
    )


def _room_points(rooms: list[Any] | None) -> dict[str, tuple[float, float]]:
    points: dict[str, tuple[float, float]] = {}
    if not isinstance(rooms, list):
        return points
    for room in rooms:
        if not isinstance(room, dict):
            continue
        name = str(room.get("name") or "").strip()
        x = _num(room.get("x_local", room.get("x")))
        y = _num(room.get("y_local", room.get("y")))
        if name and x is not None and y is not None:
            points[name] = (x, y)
    return points


def align_layout_points(
    items: list[dict[str, Any]],
    *,
    walls: dict[str, Any],
    rooms: list[Any] | None = None,
) -> dict[str, Any]:
    """Translate layout points onto the wall plan when they sit on another copy."""
    bbox = wall_bbox(walls)
    points = [point for item in items if isinstance(item, dict) for point in [_xy(item)] if point]
    if not points or bbox is None:
        return {
            "status": "empty" if not points else "needs_alignment",
            "method": "none",
            "dx": 0.0,
            "dy": 0.0,
            "inside_count": 0,
            "item_count": len(points),
        }

    inside = sum(1 for point in points if _inside_bbox(point, bbox))
    if inside >= max(1, math.ceil(len(points) * 0.6)):
        return {
            "status": "aligned",
            "method": "already_on_wall_plan",
            "dx": 0.0,
            "dy": 0.0,
            "inside_count": inside,
            "item_count": len(points),
        }

    room_points = _room_points(rooms)
    candidates: list[tuple[str, float, float]] = []
    cx = sum(point[0] for point in points) / len(points)
    cy = sum(point[1] for point in points) / len(points)
    if room_points:
        rcx = sum(point[0] for point in room_points.values()) / len(room_points)
        rcy = sum(point[1] for point in room_points.values()) / len(room_points)
        candidates.append(("room_centroid", rcx - cx, rcy - cy))
    wall_cx = (bbox[0] + bbox[2]) / 2.0
    wall_cy = (bbox[1] + bbox[3]) / 2.0
    candidates.append(("wall_bbox_center", wall_cx - cx, wall_cy - cy))

    best: tuple[float, str, float, float, int] | None = None
    for method, dx, dy in candidates:
        shifted = [(point[0] + dx, point[1] + dy) for point in points]
        inside_count = sum(1 for point in shifted if _inside_bbox(point, bbox))
        room_error = 0.0
        matched = 0
        for item in items:
            if not isinstance(item, dict):
                continue
            point = _xy(item)
            room = room_points.get(str(item.get("nearest_room") or ""))
            if point is None or room is None:
                continue
            room_error += math.hypot(point[0] + dx - room[0], point[1] + dy - room[1])
            matched += 1
        mean_error = room_error / matched if matched else 1e9
        score = inside_count * 10000.0 - mean_error
        if best is None or score > best[0]:
            best = (score, method, dx, dy, inside_count)

    assert best is not None
    _, method, dx, dy, inside_count = best
    aligned = inside_count >= max(1, math.ceil(len(points) * 0.6))
    return {
        "status": "aligned" if aligned else "needs_alignment",
        "method": method,
        "dx": round(dx, 1),
        "dy": round(dy, 1),
        "inside_count": inside_count,
        "item_count": len(points),
    }


def _component_type(name: str) -> str:
    text = name or ""
    rules = (
        ("bed", r"床"),
        ("sofa", r"沙发"),
        ("table", r"桌|台"),
        ("chair", r"椅"),
        ("cabinet", r"柜|冰箱|消毒"),
        ("fixture", r"盆|马桶|淋浴|洗衣机|烟机"),
        ("appliance", r"投影|空调|电视"),
    )
    for kind, pattern in rules:
        if re.search(pattern, text):
            return kind
    return "furniture"


def _safe_id(prefix: str, raw: str) -> str:
    cleaned = re.sub(r"[^a-zA-Z0-9_]+", "_", raw).strip("_")
    return f"{prefix}_{cleaned or 'item'}"


def layout_components_from_interpretation(
    import_id: str,
    interpretation: dict[str, Any],
    *,
    walls: dict[str, Any],
    sheet_role: str = "architectural",
) -> tuple[dict[str, dict[str, Any]], dict[str, Any]]:
    furniture = interpretation.get("furniture")
    items = [item for item in furniture if isinstance(item, dict)] if isinstance(furniture, list) else []
    alignment = align_layout_points(
        items,
        walls=walls,
        rooms=interpretation.get("rooms") if isinstance(interpretation.get("rooms"), list) else [],
    )
    components: dict[str, dict[str, Any]] = {}
    for index, item in enumerate(items, start=1):
        point = _xy(item)
        if point is None:
            continue
        x = point[0] + float(alignment["dx"])
        y = point[1] + float(alignment["dy"])
        width = _num(item.get("width_mm")) or 600.0
        depth = _num(item.get("depth_mm")) or 600.0
        height = _num(item.get("height_mm")) or 750.0
        name = str(item.get("name") or f"家具{index}")
        component_id = _safe_id(import_id, str(item.get("id") or f"furn_{index:03d}"))
        status = "candidate" if alignment["status"] == "aligned" else "needs_alignment"
        components[component_id] = {
            "type": _component_type(name),
            "name": name,
            "position": [round(x, 1), round(y, 1), 0.0],
            "rotation": _num(item.get("rotation_deg")) or 0.0,
            "dimensions": {
                "width": round(width, 1),
                "depth": round(depth, 1),
                "height": round(height, 1),
            },
            "bounds": {
                "min": [round(x - width / 2.0, 1), round(y - depth / 2.0, 1), 0.0],
                "max": [round(x + width / 2.0, 1), round(y + depth / 2.0, 1), round(height, 1)],
            },
            "layer": "Furniture",
            "execution_policy": "preview_only",
            "source": {
                "kind": "import_layout",
                "import_id": import_id,
                "candidate_id": item.get("id"),
                "sheet_role": sheet_role,
                "nearest_room": item.get("nearest_room"),
                "placement_status": status,
                "alignment_method": alignment["method"],
            },
        }
    return components, alignment


def layout_mep_from_interpretation(
    import_id: str,
    interpretation: dict[str, Any],
    *,
    walls: dict[str, Any],
    sheet_role: str = "architectural",
) -> tuple[dict[str, dict[str, Any]], dict[str, Any]]:
    mep = interpretation.get("mep")
    raw_items = mep.get("items") if isinstance(mep, dict) else interpretation.get("mep_items")
    items = [item for item in raw_items if isinstance(item, dict)] if isinstance(raw_items, list) else []
    alignment = align_layout_points(
        items,
        walls=walls,
        rooms=interpretation.get("rooms") if isinstance(interpretation.get("rooms"), list) else [],
    )
    points: dict[str, dict[str, Any]] = {}
    for index, item in enumerate(items, start=1):
        point = _xy(item)
        if point is None:
            continue
        mep_id = _safe_id(import_id, str(item.get("id") or f"mep_{index:03d}"))
        points[mep_id] = {
            "name": str(item.get("name") or f"点位{index}"),
            "domain": str(item.get("domain") or "mep"),
            "position": [
                round(point[0] + float(alignment["dx"]), 1),
                round(point[1] + float(alignment["dy"]), 1),
                0.0,
            ],
            "execution_policy": "preview_only",
            "source": {
                "kind": "import_layout",
                "import_id": import_id,
                "candidate_id": item.get("id"),
                "sheet_role": sheet_role,
                "nearest_room": item.get("nearest_room"),
                "placement_status": (
                    "candidate" if alignment["status"] == "aligned" else "needs_alignment"
                ),
            },
        }
    return points, alignment


def _drop_import_layout(collection: dict[str, Any], import_id: str) -> None:
    for entity_id, entity in list(collection.items()):
        source = entity.get("source") if isinstance(entity, dict) else None
        if isinstance(source, dict) and source.get("import_id") == import_id and source.get("kind") == "import_layout":
            del collection[entity_id]


def merge_sheet_layout_into_design_model(
    design_model: dict[str, Any],
    interpretation: dict[str, Any],
    *,
    import_id: str,
    sheet_role: str = "architectural",
) -> dict[str, Any]:
    """Write aligned furniture/MEP candidates without replacing confirmed walls."""
    walls = design_model.get("walls") if isinstance(design_model.get("walls"), dict) else {}
    components, furniture_alignment = layout_components_from_interpretation(
        import_id,
        interpretation,
        walls=walls,
        sheet_role=sheet_role,
    )
    mep_points, mep_alignment = layout_mep_from_interpretation(
        import_id,
        interpretation,
        walls=walls,
        sheet_role=sheet_role,
    )
    design_model.setdefault("components", {})
    design_model.setdefault("mep", {})
    if not isinstance(design_model["components"], dict):
        design_model["components"] = {}
    if not isinstance(design_model["mep"], dict):
        design_model["mep"] = {}
    _drop_import_layout(design_model["components"], import_id)
    _drop_import_layout(design_model["mep"], import_id)
    design_model["components"].update(components)
    design_model["mep"].update(mep_points)
    elevation_merge = merge_elevations_into_design_model(
        design_model,
        interpretation,
        import_id=import_id,
        sheet_role=sheet_role,
    )
    ceiling_merge = merge_ceiling_into_design_model(
        design_model,
        interpretation,
        import_id=import_id,
        sheet_role=sheet_role,
    )

    metadata = design_model.setdefault("metadata", {})
    sheets = metadata.setdefault("sheets", {})
    if not isinstance(sheets, dict):
        sheets = {}
        metadata["sheets"] = sheets
    sheets[import_id] = {
        "sheet_role": sheet_role,
        "furniture_count": len(components),
        "mep_count": len(mep_points),
        "elevation_mark_count": elevation_merge.get("mark_count", 0),
        "lighting_count": ceiling_merge.get("lighting_count", 0),
        "ceiling_zone_count": ceiling_merge.get("ceiling_zone_count", 0),
        "furniture_alignment": furniture_alignment,
        "mep_alignment": mep_alignment,
        "updated_at": utc_now(),
    }
    metadata["layout"] = {
        "component_count": len(design_model["components"]),
        "mep_count": len(design_model["mep"]),
        "preview_only": True,
        "updated_at": utc_now(),
    }
    return {
        "component_count": len(components),
        "mep_count": len(mep_points),
        "elevation_mark_count": elevation_merge.get("mark_count", 0),
        "lighting_count": ceiling_merge.get("lighting_count", 0),
        "ceiling_zone_count": ceiling_merge.get("ceiling_zone_count", 0),
        "furniture_alignment": furniture_alignment,
        "mep_alignment": mep_alignment,
    }


def is_preview_only_instance(instance: dict[str, Any] | None) -> bool:
    if not isinstance(instance, dict):
        return False
    if instance.get("execution_policy") == "preview_only":
        return True
    source = instance.get("source")
    if isinstance(source, dict) and source.get("placement_status") in _LAYOUT_STATUSES:
        return source.get("placement_status") != "confirmed" or not instance.get("component_ref")
    return False


_CORRECTION_FIELDS = {
    "component": {"name", "position", "rotation", "dimensions", "placement_status"},
    "wall": {"path", "height", "thickness"},
    "opening": {"host_wall", "offset", "width", "height"},
    "lighting": {"position", "name", "type"},
    "mep": {"position", "name", "domain"},
    "space": {"type", "center"},
}
_COLLECTION_FOR_KIND = {
    "component": "components",
    "wall": "walls",
    "opening": "openings",
    "lighting": "lighting",
    "mep": "mep",
    "space": "spaces",
}


def apply_design_model_correction(
    design_model: dict[str, Any],
    *,
    target_kind: str,
    target_id: str,
    patch: dict[str, Any],
    summary: str,
) -> dict[str, Any]:
    """Apply one structured edit and append a revision. Does not rewrite other domains."""
    if target_kind not in _COLLECTION_FOR_KIND:
        raise ValueError(f"unsupported target_kind: {target_kind}")
    if not isinstance(patch, dict) or not patch:
        raise ValueError("patch must be a non-empty object")
    if not str(summary or "").strip():
        raise ValueError("summary is required")

    collection_name = _COLLECTION_FOR_KIND[target_kind]
    collection = design_model.setdefault(collection_name, {})
    if not isinstance(collection, dict):
        raise ValueError(f"{collection_name} must be an object")

    revision = {
        "id": f"rev_{len((design_model.get('metadata') or {}).get('revisions') or []) + 1:03d}",
        "at": utc_now(),
        "target_kind": target_kind,
        "target_id": target_id,
        "summary": summary.strip(),
        "patch": patch,
    }

    if patch.get("delete") is True:
        if target_id not in collection:
            raise ValueError(f"{target_kind} {target_id} not found")
        revision["before"] = collection.pop(target_id)
    else:
        entity = collection.get(target_id)
        if not isinstance(entity, dict):
            raise ValueError(f"{target_kind} {target_id} not found")
        allowed = _CORRECTION_FIELDS[target_kind]
        unknown = sorted(set(patch) - allowed)
        if unknown:
            raise ValueError(f"unsupported patch fields: {', '.join(unknown)}")
        revision["before"] = {key: entity.get(key) for key in patch}
        for key, value in patch.items():
            if key == "placement_status":
                source = entity.setdefault("source", {})
                if not isinstance(source, dict):
                    source = {}
                    entity["source"] = source
                source["placement_status"] = value
                if value == "confirmed":
                    entity["execution_policy"] = "execute"
                continue
            entity[key] = value

    metadata = design_model.setdefault("metadata", {})
    revisions = metadata.setdefault("revisions", [])
    if not isinstance(revisions, list):
        revisions = []
        metadata["revisions"] = revisions
    revisions.append(revision)
    metadata["execution_sync"] = {
        **(metadata.get("execution_sync") if isinstance(metadata.get("execution_sync"), dict) else {}),
        "status": "dirty",
        "reason": "design_model_correction",
        "updated_at": utc_now(),
    }
    return revision
