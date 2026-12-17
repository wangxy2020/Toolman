"""Detect wall centerlines from bands and paired faces. Pixels stay pixels until scale is confirmed."""

from __future__ import annotations

import math
from pathlib import Path

import numpy as np
from PIL import Image

from .raster_geom import map_processed_to_page
from .raster_wall_runs import ink_mask, pieces_from_mask


def _piece_geometry(piece: dict) -> dict:
    if piece["axis"] == "h":
        y = (piece["y0"] + piece["y1"]) / 2.0
        start, end = [float(piece["x0"]), y], [float(piece["x1"]), y]
        boundary = [[piece["x0"], piece["y0"]], [piece["x1"], piece["y0"]], [piece["x1"], piece["y1"]], [piece["x0"], piece["y1"]]]
    else:
        x = (piece["x0"] + piece["x1"]) / 2.0
        start, end = [x, float(piece["y0"])], [x, float(piece["y1"])]
        boundary = [[piece["x0"], piece["y0"]], [piece["x1"], piece["y0"]], [piece["x1"], piece["y1"]], [piece["x0"], piece["y1"]]]
    return {"start": start, "end": end, "boundary": boundary, "thickness_px": float(piece["thickness"])}


def _map_point(point: list[float], transform: dict | None) -> list[float]:
    if not transform:
        return [round(point[0], 2), round(point[1], 2)]
    x, y = map_processed_to_page(point[0], point[1], transform)
    return [round(x, 2), round(y, 2)]


def _erase_text(mask: np.ndarray, annotations: list[dict], transform: dict | None) -> np.ndarray:
    cleaned = mask.copy()
    height, width = cleaned.shape
    for item in annotations:
        bbox = item.get("bbox") or []
        if len(bbox) != 4:
            continue
        # Annotations are page pixels; detection runs on the processed image. Skip erase when a deskew step exists.
        if transform and transform.get("steps"):
            continue
        x0, y0, x1, y1 = [int(round(value)) for value in bbox]
        x0, y0 = max(0, x0 - 2), max(0, y0 - 2)
        x1, y1 = min(width - 1, x1 + 2), min(height - 1, y1 + 2)
        cleaned[y0 : y1 + 1, x0 : x1 + 1] = False
    return cleaned


def _oblique_pieces(image: Image.Image, config: dict) -> list[dict]:
    pieces = []
    src_w, src_h = image.size
    min_len = int(config.get("wall_min_length_px") or 40)
    for angle in range(-45, 46, 15):
        if angle == 0:
            continue
        rotated = image.rotate(angle, expand=True, fillcolor=255)
        found = pieces_from_mask(
            ink_mask(np.asarray(rotated)),
            min_len,
            int(config.get("wall_thickness_min_px") or 4),
            int(config.get("wall_thickness_max_px") or 28),
        )
        for piece in found:
            if piece["axis"] != "h":
                continue
            geom = _piece_geometry(piece)
            start = _invert_rotate(geom["start"], angle, src_w, src_h, rotated.size)
            end = _invert_rotate(geom["end"], angle, src_w, src_h, rotated.size)
            if math.hypot(end[0] - start[0], end[1] - start[1]) < min_len:
                continue
            pieces.append({"axis": "oblique", "kind": piece["kind"], "start": start, "end": end, "thickness_px": geom["thickness_px"], "boundary": [], "angle_deg": angle})
    return pieces


def _invert_rotate(point: list[float], angle: float, src_w: int, src_h: int, dst_size: tuple[int, int]) -> list[float]:
    radians = math.radians(angle)
    dx, dy = point[0] - dst_size[0] / 2.0, point[1] - dst_size[1] / 2.0
    rx = dx * math.cos(radians) + dy * math.sin(radians)
    ry = -dx * math.sin(radians) + dy * math.cos(radians)
    return [rx + src_w / 2.0, ry + src_h / 2.0]


def _arc_candidates(mask: np.ndarray) -> list[dict]:
    height, width = mask.shape
    step = 2 if max(height, width) > 400 else 1
    visited = np.zeros(mask.shape, dtype=bool)
    candidates = []
    for y in range(0, height, step):
        for x in range(0, width, step):
            if not mask[y, x] or visited[y, x]:
                continue
            stack = [(x, y)]
            visited[y, x] = True
            points = []
            while stack and len(points) < 2500:
                cx, cy = stack.pop()
                points.append((cx, cy))
                for nx, ny in ((cx + step, cy), (cx - step, cy), (cx, cy + step), (cx, cy - step)):
                    if 0 <= nx < width and 0 <= ny < height and mask[ny, nx] and not visited[ny, nx]:
                        visited[ny, nx] = True
                        stack.append((nx, ny))
            if len(points) < 30:
                continue
            xs = [point[0] for point in points]
            ys = [point[1] for point in points]
            bw, bh = max(xs) - min(xs) + 1, max(ys) - min(ys) + 1
            if min(bw, bh) < 24 or max(bw, bh) / max(min(bw, bh), 1) > 1.6:
                continue
            cx = sum(xs) / len(xs)
            cy = sum(ys) / len(ys)
            radii = [math.hypot(x - cx, y - cy) for x, y in points]
            mean_r = sum(radii) / len(radii)
            if mean_r <= 1:
                continue
            variance = sum((radius - mean_r) ** 2 for radius in radii) / len(radii)
            if (variance ** 0.5) / mean_r > 0.18:
                continue
            ink_ratio = len(points) / float(bw * bh)
            if ink_ratio > 0.45:
                continue
            candidates.append(
                {
                    "axis": "arc",
                    "kind": "curved_component",
                    "start": [float(min(xs)), float(sum(ys) / len(ys))],
                    "end": [float(max(xs)), float(sum(ys) / len(ys))],
                    "thickness_px": None,
                    "boundary": [],
                }
            )
    return candidates


def _merge_collinear(walls: list[dict], snap: float) -> list[dict]:
    merged = []
    used = set()
    for i, wall in enumerate(walls):
        if i in used or wall.get("axis") not in {"h", "v"}:
            if i not in used:
                merged.append(wall)
            continue
        current = dict(wall)
        used.add(i)
        changed = True
        while changed:
            changed = False
            for j, other in enumerate(walls):
                if j in used or other.get("axis") != current.get("axis"):
                    continue
                if abs(float(other.get("thickness_px") or 0) - float(current.get("thickness_px") or 0)) > 3:
                    continue
                if current["axis"] == "h":
                    if abs(current["start"][1] - other["start"][1]) > 2:
                        continue
                    gap = max(other["start"][0], current["start"][0]) - min(other["end"][0], current["end"][0])
                    # A door-sized break stays open. Only tiny drafting gaps may join.
                    if gap > snap or gap < -2:
                        continue
                    current["start"][0] = min(current["start"][0], other["start"][0])
                    current["end"][0] = max(current["end"][0], other["end"][0])
                else:
                    if abs(current["start"][0] - other["start"][0]) > 2:
                        continue
                    gap = max(other["start"][1], current["start"][1]) - min(other["end"][1], current["end"][1])
                    if gap > snap or gap < -2:
                        continue
                    current["start"][1] = min(current["start"][1], other["start"][1])
                    current["end"][1] = max(current["end"][1], other["end"][1])
                current["merge_evidence"] = {"reason": "tiny_collinear_gap", "gap_px": gap, "confidence": 0.55}
                used.add(j)
                changed = True
        merged.append(current)
    return merged


def detect_walls(binary_path: Path, config: dict, annotations: list[dict] | None = None, transform: dict | None = None, scale: dict | None = None) -> dict:
    with Image.open(binary_path) as image:
        gray = image.convert("L")
        mask = _erase_text(ink_mask(np.asarray(gray)), annotations or [], transform)
        min_len = int(config.get("wall_min_length_px") or 40)
        pieces = pieces_from_mask(
            mask,
            min_len,
            int(config.get("wall_thickness_min_px") or 4),
            int(config.get("wall_thickness_max_px") or 28),
        )
        raw = []
        for piece in pieces:
            geom = _piece_geometry(piece)
            raw.append({**geom, "axis": piece["axis"], "kind": piece["kind"]})
        raw.extend(_oblique_pieces(gray, config))
        raw.extend(_arc_candidates(mask))
    walls = _merge_collinear(raw, float(config.get("wall_merge_gap_px") or 3))
    pixel_to_mm = scale.get("pixel_to_mm") if isinstance(scale, dict) and scale.get("usable_for_engineering_mm") else None
    records = []
    for index, wall in enumerate(walls, start=1):
        start = _map_point(wall["start"], transform)
        end = _map_point(wall["end"], transform)
        boundary = [_map_point(point, transform) for point in wall.get("boundary") or []]
        length_px = math.hypot(end[0] - start[0], end[1] - start[1])
        record = {
            "id": f"wall_{index:03d}",
            "wall_id": f"wall_{index:03d}",
            "wall_type": "unknown_wall",
            "geometry": {"centerline": [start, end], "boundary": boundary},
            "centerline": [start, end],
            "boundary": boundary,
            "path_px": [[start[0], start[1], 0.0], [end[0], end[1], 0.0]],
            "path": [[start[0], start[1], 0.0], [end[0], end[1], 0.0]],
            "thickness": None,
            "thickness_px": wall.get("thickness_px"),
            "length": None,
            "length_px": round(length_px, 2),
            "height": None,
            "start_point": start,
            "end_point": end,
            "connected_walls": [],
            "connected_openings": [],
            "confidence": 0.4 if wall.get("axis") == "arc" else (0.5 if wall.get("axis") == "oblique" else 0.68),
            "source": "raster_vision",
            "provenance": {"method": wall.get("kind"), "axis": wall.get("axis"), "merge": wall.get("merge_evidence")},
            "manually_verified": False,
            "units": "px",
            "needs_confirmation": wall.get("axis") in {"oblique", "arc"},
            "estimated": True,
            "structural_status": "unconfirmed",
        }
        if pixel_to_mm:
            record["thickness"] = None if wall.get("thickness_px") is None else round(float(wall["thickness_px"]) * pixel_to_mm, 1)
            record["length"] = round(length_px * pixel_to_mm, 1)
            record["path"] = [
                [round(start[0] * pixel_to_mm, 1), round(start[1] * pixel_to_mm, 1), 0.0],
                [round(end[0] * pixel_to_mm, 1), round(end[1] * pixel_to_mm, 1), 0.0],
            ]
            record["units"] = "mm"
        records.append(record)
    return {"walls": records, "units": "mm" if pixel_to_mm else "px", "method": "bands_and_paired_faces", "mask_shape": list(mask.shape)}
