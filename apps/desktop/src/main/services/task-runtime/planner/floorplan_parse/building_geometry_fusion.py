"""Fuse A/B/C results without silently replacing a higher-priority source."""

from __future__ import annotations

import hashlib
import json


PRIORITY = (
    "manual_locked",
    "cad_vector",
    "drawing_dimension",
    "raster_vision",
    "calibrated_raster",
    "inferred",
    "estimated",
)


def stable_id(prefix: str, payload: dict) -> str:
    raw = json.dumps(payload, ensure_ascii=False, sort_keys=True, default=str)
    digest = hashlib.sha1(raw.encode("utf-8")).hexdigest()[:10]
    return f"{prefix}_{digest}"


def source_rank(item: dict) -> int:
    if item.get("manually_verified") or item.get("locked") or item.get("source") == "manual_verified":
        return 0
    source = str(item.get("source") or item.get("origin") or "")
    if source in {"cad_vector", "cad", "vector"} or item.get("strategy") == "vector_full_inventory":
        return 1
    if item.get("dimension_source") in {"drawing_dimension", "dimension_mark"} or item.get("width_source") == "dimension_mark":
        return 2
    if source == "raster_vision":
        return 3
    if item.get("dimension_source") == "calibrated_raster":
        return 4
    if item.get("estimated") or item.get("dimension_source") in {"estimated", "symbol_estimation"}:
        return 6
    return 5


def _wall_key(wall: dict) -> tuple:
    path = wall.get("path") or wall.get("centerline") or []
    if len(path) < 2:
        return (wall.get("wall_id"),)
    start, end = path[0], path[-1]
    a = (round(float(start[0]), 1), round(float(start[1]), 1))
    b = (round(float(end[0]), 1), round(float(end[1]), 1))
    return tuple(sorted((a, b)))


def fuse_building_sources(interpretation: dict) -> dict:
    walls = [item for item in interpretation.get("walls") or [] if isinstance(item, dict)]
    vision = ((interpretation.get("vision") or {}).get("geometry") or {})
    raster_walls = [item for item in vision.get("walls") or [] if isinstance(item, dict)]
    conflicts = []
    chosen = []
    used = set()
    for wall in sorted(walls, key=source_rank):
        key = _wall_key(wall)
        if key in used:
            conflicts.append({"kind": "duplicate_wall", "kept": wall.get("wall_id"), "reason": "同一中心线只保留优先级更高的来源"})
            continue
        used.add(key)
        chosen.append(wall)
    supplements = []
    for wall in raster_walls:
        key = _wall_key({"path": wall.get("path") or wall.get("path_px")})
        if key in used:
            conflicts.append(
                {
                    "kind": "cad_raster_wall",
                    "raster_id": wall.get("wall_id"),
                    "kept": "existing_wall",
                    "reason": "已有墙段优先，视觉结果保留为对照",
                }
            )
            continue
        supplements.append(wall)
    objects = [item for item in interpretation.get("interior_objects") or [] if isinstance(item, dict)]
    vision_objects = [item for item in ((interpretation.get("vision") or {}).get("objects") or {}).get("objects") or [] if isinstance(item, dict)]
    object_conflicts = ((interpretation.get("vision") or {}).get("objects") or {}).get("conflicts") or []
    return {
        "walls": chosen,
        "raster_wall_supplements": supplements,
        "openings": [item for item in interpretation.get("openings") or [] if isinstance(item, dict)],
        "rooms": [item for item in interpretation.get("rooms") or [] if isinstance(item, dict)],
        "objects": objects or vision_objects,
        "conflicts": conflicts + list(object_conflicts),
        "priority": list(PRIORITY),
        "raw_interpretation_kept": True,
    }


def coordinate_frame(interpretation: dict) -> dict:
    source_type = str(((interpretation.get("source") or {}).get("source_type")) or "")
    scale = interpretation.get("scale_calibration") if isinstance(interpretation.get("scale_calibration"), dict) else {}
    walls = interpretation.get("walls") or []
    if source_type == "raster" and not scale.get("usable_for_engineering_mm"):
        return {
            "name": "page_pixels",
            "units": "px",
            "z_axis": "up",
            "origin": "page_top_left",
            "sketchUp_ready": False,
            "reason": "扫描图尺度未确认，不能生成工程三维坐标",
        }
    if walls and all(isinstance(wall, dict) and wall.get("path") for wall in walls):
        return {
            "name": "building_mm",
            "units": "mm",
            "z_axis": "up",
            "origin": "drawing_origin",
            "sketchUp_ready": True,
            "pixel_to_mm": scale.get("pixel_to_mm"),
        }
    return {
        "name": "unknown",
        "units": "unknown",
        "z_axis": "up",
        "sketchUp_ready": False,
        "reason": "缺少可确认的工程坐标",
    }
