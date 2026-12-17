"""Detect interior symbols after wall ink is removed. Type needs label or symbol evidence."""

from __future__ import annotations

import math
from pathlib import Path

import numpy as np
from PIL import Image

from .raster_geom import map_processed_to_page
from .raster_object_catalog import classify_label
from .raster_object_geometry import geometry_from_mask
from .raster_wall_runs import ink_mask


def _structural_walls(walls: list[dict]) -> list[dict]:
    # Short interior strokes can be furniture. Mask only long or connected wall runs.
    kept = []
    for wall in walls:
        length = float(wall.get("length_px") or 0)
        linked = len(wall.get("connected_walls") or [])
        if length >= 140 or linked >= 2:
            kept.append(wall)
    return kept


def _wall_mask(shape: tuple[int, int], walls: list[dict]) -> np.ndarray:
    barrier = np.zeros(shape, dtype=bool)
    height, width = shape
    for wall in walls:
        start, end = wall.get("start_point"), wall.get("end_point")
        if not start or not end:
            continue
        thickness = max(2, int(round(float(wall.get("thickness_px") or 6))) + 2)
        steps = max(int(math.hypot(end[0] - start[0], end[1] - start[1])), 1)
        for step in range(steps + 1):
            t = step / steps
            x = int(round(start[0] + (end[0] - start[0]) * t))
            y = int(round(start[1] + (end[1] - start[1]) * t))
            barrier[max(0, y - thickness) : min(height, y + thickness + 1), max(0, x - thickness) : min(width, x + thickness + 1)] = True
    return barrier


def _components(mask: np.ndarray, min_pixels: int, max_pixels: int) -> list[np.ndarray]:
    height, width = mask.shape
    seen = np.zeros_like(mask, dtype=bool)
    found = []
    for y in range(height):
        row = mask[y]
        for x in range(width):
            if not row[x] or seen[y, x]:
                continue
            stack = [(x, y)]
            seen[y, x] = True
            pixels = []
            while stack:
                cx, cy = stack.pop()
                pixels.append((cx, cy))
                for nx, ny in ((cx + 1, cy), (cx - 1, cy), (cx, cy + 1), (cx, cy - 1)):
                    if 0 <= nx < width and 0 <= ny < height and mask[ny, nx] and not seen[ny, nx]:
                        seen[ny, nx] = True
                        stack.append((nx, ny))
            if min_pixels <= len(pixels) <= max_pixels:
                component = np.zeros_like(mask, dtype=bool)
                for px, py in pixels:
                    component[py, px] = True
                found.append(component)
    return found


def _nearby_label(bbox: list[float], annotations: list[dict]) -> dict | None:
    best = None
    for item in annotations:
        text = str(item.get("text") or "").strip()
        box = item.get("bbox") or []
        if not text or len(box) != 4:
            continue
        cx, cy = (box[0] + box[2]) / 2.0, (box[1] + box[3]) / 2.0
        if bbox[0] - 18 <= cx <= bbox[2] + 18 and bbox[1] - 18 <= cy <= bbox[3] + 18:
            classified = classify_label(text)
            if classified and (best is None or classified[0] != "unknown_object"):
                best = {"text": text, "bbox": box, "object_type": classified[0], "object_category": classified[1]}
    return best


def legend_entries(annotations: list[dict]) -> list[dict]:
    legends = []
    markers = [item for item in annotations if "图例" in str(item.get("text") or "") or "legend" in str(item.get("text") or "").lower()]
    if not markers:
        return legends
    for item in annotations:
        classified = classify_label(str(item.get("text") or ""))
        if not classified:
            continue
        box = item.get("bbox") or []
        if len(box) != 4:
            continue
        near = any(
            abs(((box[1] + box[3]) / 2.0) - (((marker.get("bbox") or [0, 0, 0, 0])[1] + (marker.get("bbox") or [0, 0, 0, 0])[3]) / 2.0)) < 80
            for marker in markers
            if len(marker.get("bbox") or []) == 4
        )
        if near:
            legends.append({"text": item.get("text"), "object_type": classified[0], "object_category": classified[1], "bbox": box, "source": "legend"})
    return legends


def _map_point(point: list[float], transform: dict | None) -> list[float]:
    if not transform or not transform.get("steps"):
        return [round(point[0], 2), round(point[1], 2)]
    x, y = map_processed_to_page(point[0], point[1], transform)
    return [round(x, 2), round(y, 2)]


def detect_raster_objects(binary_path: Path, walls: list[dict], annotations: list[dict], transform: dict | None, config: dict, scale: dict | None) -> dict:
    with Image.open(binary_path) as image:
        mask = ink_mask(np.asarray(image.convert("L")))
    remain = mask & ~_wall_mask(mask.shape, _structural_walls(walls))
    min_pixels = int(config.get("object_min_pixels") or 24)
    max_pixels = int(config.get("object_max_pixels") or 8000)
    legends = legend_entries(annotations)
    pixel_to_mm = scale.get("pixel_to_mm") if isinstance(scale, dict) and scale.get("usable_for_engineering_mm") else None
    objects = []
    for index, component in enumerate(_components(remain, min_pixels, max_pixels), start=1):
        geom = geometry_from_mask(component)
        if not geom.get("bbox"):
            continue
        label = _nearby_label(geom["bbox"], annotations)
        legend = None
        if label:
            legend = next((item for item in legends if item["object_type"] == label["object_type"]), None)
        object_type = "unknown_object"
        category = "unknown"
        evidence = []
        confidence = 0.28
        if label:
            object_type = label["object_type"]
            category = label["object_category"]
            evidence.append({"kind": "nearby_label", "text": label["text"]})
            confidence = 0.62
        if legend:
            evidence.append({"kind": "legend", "text": legend["text"], "object_type": legend["object_type"]})
            confidence = max(confidence, 0.7)
        if geom["geometry_type"] == "estimated_bbox":
            evidence.append({"kind": "bbox_only"})
            confidence = min(confidence, 0.35)
        center = _map_point(geom["center"], transform)
        bbox = geom["bbox"]
        mapped_bbox = [*_map_point(bbox[:2], transform), *_map_point(bbox[2:], transform)]
        width_px = abs(mapped_bbox[2] - mapped_bbox[0])
        depth_px = abs(mapped_bbox[3] - mapped_bbox[1])
        item = {
            "id": f"obj_{index:03d}",
            "object_id": f"obj_{index:03d}",
            "object_type": object_type,
            "object_category": category,
            "object_name": label["text"] if label else None,
            "geometry_type": geom["geometry_type"],
            "geometry": geom["geometry"],
            "bbox": mapped_bbox,
            "center": center,
            "width": None,
            "depth": None,
            "width_px": round(width_px, 2),
            "depth_px": round(depth_px, 2),
            "height": None,
            "rotation": geom.get("rotation"),
            "elevation": None,
            "room_id": None,
            "wall_id": None,
            "mounting_type": "unknown",
            "confidence": confidence,
            "recognition_method": "connected_component",
            "dimension_source": "unknown",
            "source": "raster_vision",
            "provenance": {"evidence": evidence, "legend": legend},
            "manually_verified": False,
            "modeling_status": "review_required",
            "units": "px",
            "needs_confirmation": object_type == "unknown_object" or geom.get("estimated"),
            "original_size": {"width_px": round(width_px, 2), "depth_px": round(depth_px, 2)},
            "size_conflict": None,
        }
        if pixel_to_mm:
            item["width"] = round(width_px * pixel_to_mm, 1)
            item["depth"] = round(depth_px * pixel_to_mm, 1)
            item["dimension_source"] = "calibrated_raster" if geom["geometry_type"] != "estimated_bbox" else "symbol_estimation"
            item["units"] = "mm"
            item["estimated_size"] = geom["geometry_type"] == "estimated_bbox"
        objects.append(item)
    return {"objects": objects, "legends": legends, "units": "mm" if pixel_to_mm else "px"}
