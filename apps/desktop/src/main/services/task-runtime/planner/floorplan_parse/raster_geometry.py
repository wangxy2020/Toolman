"""Run wall, opening, room, topology, validation, and overlay on one processed page."""

from __future__ import annotations

import json
import time
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

from .raster_geometry_fusion import fuse_geometry
from .raster_geometry_validation import validate_geometry
from .raster_geom import map_processed_to_page
from .raster_opening_detection import detect_openings
from .raster_room_reconstruction import reconstruct_rooms
from .raster_topology import build_topology
from .raster_wall_detection import detect_walls
from .raster_wall_runs import ink_mask


def _map_xy(point: list[float], transform: dict | None) -> list[float]:
    if not transform:
        return [round(float(point[0]), 2), round(float(point[1]), 2)]
    x, y = map_processed_to_page(float(point[0]), float(point[1]), transform)
    return [round(x, 2), round(y, 2)]


def _map_walls_to_page(walls: list[dict], transform: dict | None, scale: dict | None) -> None:
    if not transform or not transform.get("steps"):
        return
    pixel_to_mm = scale.get("pixel_to_mm") if isinstance(scale, dict) and scale.get("usable_for_engineering_mm") else None
    for wall in walls:
        start = _map_xy(wall["start_point"], transform)
        end = _map_xy(wall["end_point"], transform)
        wall["start_point"] = start
        wall["end_point"] = end
        wall["centerline"] = [start, end]
        wall["boundary"] = [_map_xy(point, transform) for point in wall.get("boundary") or []]
        wall["geometry"] = {"centerline": [start, end], "boundary": wall["boundary"]}
        wall["path_px"] = [[start[0], start[1], 0.0], [end[0], end[1], 0.0]]
        if pixel_to_mm:
            wall["path"] = [
                [round(start[0] * pixel_to_mm, 1), round(start[1] * pixel_to_mm, 1), 0.0],
                [round(end[0] * pixel_to_mm, 1), round(end[1] * pixel_to_mm, 1), 0.0],
            ]
        else:
            wall["path"] = wall["path_px"]


def _map_rooms_to_page(rooms: list[dict], transform: dict | None, scale: dict | None) -> None:
    if not transform or not transform.get("steps"):
        return
    pixel_to_mm = scale.get("pixel_to_mm") if isinstance(scale, dict) and scale.get("usable_for_engineering_mm") else None
    for room in rooms:
        mapped = [_map_xy(point, transform) for point in room.get("polygon_px") or []]
        room["polygon_px"] = mapped
        room["centroid"] = _map_xy(room.get("centroid") or [0, 0], transform)
        if pixel_to_mm:
            room["polygon"] = [[round(point[0] * pixel_to_mm, 1), round(point[1] * pixel_to_mm, 1)] for point in mapped]
            room["centroid"] = [round(room["centroid"][0] * pixel_to_mm, 1), round(room["centroid"][1] * pixel_to_mm, 1)]
        else:
            room["polygon"] = mapped


def _overlay(page: dict, geometry: dict, output: Path) -> str | None:
    source = (page.get("images") or {}).get("original") or (page.get("images") or {}).get("deskewed")
    if not source or not Path(source).is_file():
        return None
    with Image.open(source) as image:
        canvas = image.convert("RGB")
    draw = ImageDraw.Draw(canvas)
    for wall in geometry.get("walls") or []:
        start, end = wall.get("start_point"), wall.get("end_point")
        if start and end:
            draw.line([tuple(start), tuple(end)], fill=(220, 40, 40), width=2)
        boundary = wall.get("boundary") or []
        if len(boundary) >= 2:
            draw.line([tuple(point) for point in boundary] + [tuple(boundary[0])], fill=(220, 120, 40), width=1)
    for opening in geometry.get("openings") or []:
        center = opening.get("center") or []
        if len(center) >= 2:
            x, y = center[0], center[1]
            draw.ellipse((x - 4, y - 4, x + 4, y + 4), outline=(40, 90, 220), width=2)
    for room in geometry.get("rooms") or []:
        polygon = room.get("polygon_px") or []
        if len(polygon) >= 3:
            draw.line([tuple(point) for point in polygon] + [tuple(polygon[0])], fill=(40, 160, 70), width=2)
        if room.get("room_name") and room.get("centroid"):
            draw.text(tuple(room["centroid"]), str(room["room_name"]), fill=(20, 90, 20))
    for conflict in geometry.get("conflicts") or []:
        draw.text((8, 8), "conflict", fill=(180, 0, 0))
        break
    output.parent.mkdir(parents=True, exist_ok=True)
    canvas.save(output)
    return str(output)


def recognize_page(page: dict, config: dict) -> dict:
    started = time.perf_counter()
    images = page.get("images") or {}
    binary_path = images.get("binary")
    if not binary_path or not Path(binary_path).is_file():
        return {"ok": False, "error": "缺少二值图，几何识别未执行", "walls": [], "openings": [], "rooms": []}
    scale = page.get("scale") or {}
    transform = page.get("transform") or {}
    timings = {}
    mark = time.perf_counter()
    # Detect in processed pixels first. Mapping to the page happens after rooms are rebuilt.
    detected = detect_walls(Path(binary_path), config, page.get("annotations") or [], None, None)
    timings["walls_ms"] = int((time.perf_counter() - mark) * 1000)
    with Image.open(binary_path) as image:
        mask = ink_mask(np.asarray(image.convert("L")))
    mark = time.perf_counter()
    openings = detect_openings(detected["walls"], page.get("annotations") or [], None, mask, config)
    timings["openings_ms"] = int((time.perf_counter() - mark) * 1000)
    mark = time.perf_counter()
    rooms_result = reconstruct_rooms(mask.shape, detected["walls"], openings, [], None)
    timings["rooms_ms"] = int((time.perf_counter() - mark) * 1000)
    walls = detected["walls"]
    rooms = rooms_result["rooms"]
    _map_walls_to_page(walls, transform, scale)
    _map_rooms_to_page(rooms, transform, scale)
    if isinstance(scale, dict) and scale.get("usable_for_engineering_mm"):
        pixel_to_mm = float(scale["pixel_to_mm"])
        for opening in openings:
            opening["width"] = round(float(opening["width_px"]) * pixel_to_mm, 1)
            opening["units"] = "mm"
            opening["width_source"] = "estimated"
            center = opening.get("center") or [0, 0, 0]
            mapped = _map_xy(center[:2], transform)
            opening["center"] = [mapped[0], mapped[1], 0.0]
            opening["geometry"]["center"] = mapped
        for wall in walls:
            if wall.get("thickness_px") is not None:
                wall["thickness"] = round(float(wall["thickness_px"]) * pixel_to_mm, 1)
            wall["length"] = round(float(wall.get("length_px") or 0) * pixel_to_mm, 1)
            wall["units"] = "mm"
        for room in rooms:
            room["area"] = round(float(room.get("area_px") or 0) * pixel_to_mm * pixel_to_mm / 1_000_000.0, 3)
            room["area_unit"] = "m2"
            room["units"] = "mm"
    else:
        for opening in openings:
            center = opening.get("center") or [0, 0, 0]
            mapped = _map_xy(center[:2], transform)
            opening["center"] = [mapped[0], mapped[1], 0.0]
            opening["width"] = None
            opening["units"] = "px"
    from .raster_room_reconstruction import _associate_labels

    unused = _associate_labels(rooms, page.get("annotations") or [])
    mark = time.perf_counter()
    topology = build_topology(walls, openings, rooms, float(config.get("wall_snap_px") or 8))
    timings["topology_ms"] = int((time.perf_counter() - mark) * 1000)
    validation = validate_geometry(walls, openings, rooms, topology, scale)
    geometry = {
        "ok": True,
        "walls": walls,
        "openings": openings,
        "rooms": rooms,
        "topology": topology,
        "validation": validation,
        "unassociated_labels": unused,
        "units": "mm" if scale.get("usable_for_engineering_mm") else "px",
        "scale_usable": bool(scale.get("usable_for_engineering_mm")),
        "timings_ms": timings,
        "elapsed_ms": int((time.perf_counter() - started) * 1000),
        "method": detected.get("method"),
        "raw_preserved": True,
    }
    page_dir = Path(page.get("output") or ".").parent
    geometry["overlay"] = _overlay(page, geometry, page_dir / "geometry_overlay.png")
    raw_path = page_dir / "geometry_raw.json"
    raw_path.write_text(json.dumps(geometry, ensure_ascii=False, indent=2), encoding="utf-8")
    geometry["raw_path"] = str(raw_path)
    return geometry


def apply_manual_geometry(geometry: dict, corrections: list[dict]) -> dict:
    """Manual edits outrank automatic geometry and leave the raw record untouched."""
    updated = json.loads(json.dumps(geometry))
    changes = []
    for correction in corrections:
        op = str(correction.get("op") or "")
        values = correction.get("values") if isinstance(correction.get("values"), dict) else {}
        if op == "remove_wall":
            wall_id = (correction.get("match") or {}).get("wall_id")
            before = len(updated.get("walls") or [])
            updated["walls"] = [wall for wall in updated.get("walls") or [] if wall.get("wall_id") != wall_id]
            changes.append({"op": op, "wall_id": wall_id, "removed": before - len(updated["walls"])})
        elif op == "add_wall" and isinstance(values.get("path"), list):
            wall_id = f"wall_manual_{len(updated.get('walls') or []) + 1:03d}"
            updated.setdefault("walls", []).append(
                {
                    "wall_id": wall_id,
                    "path": values["path"],
                    "thickness": values.get("thickness"),
                    "source": "manual_verified",
                    "manually_verified": True,
                    "provenance": {"method": "manual"},
                }
            )
            changes.append({"op": op, "wall_id": wall_id})
        elif op == "rename_room":
            room_id = (correction.get("match") or {}).get("room_id")
            for room in updated.get("rooms") or []:
                if room.get("id") == room_id and values.get("name"):
                    room["room_name"] = values["name"]
                    room["name"] = values["name"]
                    room["manually_verified"] = True
                    room["source"] = "manual_verified"
                    changes.append({"op": op, "room_id": room_id, "name": values["name"]})
    updated["manual_changes"] = changes
    updated["source_priority"] = "manual_verified"
    return updated


def fuse_with_cad(cad: dict | None, geometry: dict) -> dict:
    return fuse_geometry(cad, geometry)


def promote_calibrated_geometry(interpretation: dict, geometry: dict) -> dict:
    """Copy engineering geometry only after scale calibration. Pixel results stay in vision."""
    if not geometry or not geometry.get("scale_usable"):
        interpretation["modeling_coverage"]["note"] = "尺度未确认，墙体和房间只保留像素几何，不写入毫米坐标。"
        return interpretation
    walls = []
    for wall in geometry.get("walls") or []:
        if wall.get("thickness") is None or not wall.get("path"):
            continue
        walls.append(
            {
                "wall_id": wall.get("wall_id"),
                "path": wall.get("path"),
                "thickness": wall.get("thickness"),
                "length": wall.get("length"),
                "wall_type": wall.get("wall_type") or "unknown_wall",
                "source": wall.get("source") or "raster_vision",
                "confidence": wall.get("confidence"),
                "needs_confirmation": wall.get("needs_confirmation"),
                "manually_verified": bool(wall.get("manually_verified")),
                "provenance": wall.get("provenance"),
            }
        )
    openings = []
    for opening in geometry.get("openings") or []:
        openings.append(
            {
                "opening_id": opening.get("opening_id"),
                "type": opening.get("type") or "opening",
                "width": opening.get("width"),
                "width_source": opening.get("width_source"),
                "host_wall": opening.get("host_wall"),
                "host_status": opening.get("host_status"),
                "center": opening.get("center"),
                "needs_confirmation": True if opening.get("needs_confirmation") or opening.get("width") is None else False,
                "source": opening.get("source") or "raster_vision",
                "evidence": opening.get("evidence"),
            }
        )
    rooms = []
    for room in geometry.get("rooms") or []:
        polygon = room.get("polygon") or []
        if len(polygon) < 3 or room.get("units") != "mm":
            continue
        rooms.append(
            {
                "id": room.get("id"),
                "name": room.get("room_name"),
                "polygon": polygon,
                "area_m2": room.get("area") if room.get("area_unit") == "m2" else None,
                "closure_status": room.get("closure_status"),
                "source": room.get("source") or "raster_vision",
                "needs_confirmation": True,
            }
        )
    if walls:
        interpretation["walls"] = walls
        interpretation["strategy"] = "raster_vision_geometry"
        interpretation["parse_level"] = "vision_geometry"
        interpretation["modeling_coverage"]["walls"] = "segment_paths"
        interpretation["source"]["provenance"]["rich_geometry_available"] = True
        interpretation["source"]["provenance"]["stage"] = "phase2b_raster_geometry"
    interpretation["openings"] = openings
    interpretation["rooms"] = rooms
    interpretation["modeling_coverage"]["hosted_openings"] = bool(openings) and all(item.get("host_status") == "hosted" for item in openings)
    interpretation["modeling_coverage"]["room_polygons"] = bool(rooms)
    interpretation["modeling_coverage"]["rooms"] = "polygons" if rooms else interpretation["modeling_coverage"].get("rooms")
    issues = []
    validation = geometry.get("validation") or {}
    for group in ("walls", "openings", "rooms", "topology"):
        for issue in (validation.get(group) or {}).get("issues") or []:
            issues.append(issue)
    interpretation["quality_issues"] = issues
    interpretation["modeling_allowed"] = False
    return interpretation
