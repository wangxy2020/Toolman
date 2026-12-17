"""Pixel transforms that stay reversible back to the oriented page."""

from __future__ import annotations

import math


def identity_transform() -> dict:
    return {"steps": [], "page_width": 0, "page_height": 0}


def append_step(transform: dict, step: dict) -> dict:
    updated = {"steps": [*transform.get("steps", []), step], "page_width": transform.get("page_width", 0), "page_height": transform.get("page_height", 0)}
    return updated


def map_processed_to_page(x: float, y: float, transform: dict) -> tuple[float, float]:
    px, py = float(x), float(y)
    for step in reversed(transform.get("steps") or []):
        kind = step.get("kind")
        if kind == "rotate_expand":
            px, py = _invert_rotate(px, py, step)
        elif kind == "exif":
            px, py = _invert_exif(px, py, step)
    return px, py


def map_bbox_to_page(bbox: list[float], transform: dict) -> list[float]:
    x0, y0, x1, y1 = bbox
    corners = [
        map_processed_to_page(x0, y0, transform),
        map_processed_to_page(x1, y0, transform),
        map_processed_to_page(x1, y1, transform),
        map_processed_to_page(x0, y1, transform),
    ]
    xs = [point[0] for point in corners]
    ys = [point[1] for point in corners]
    return [round(min(xs), 2), round(min(ys), 2), round(max(xs), 2), round(max(ys), 2)]


def _invert_rotate(x: float, y: float, step: dict) -> tuple[float, float]:
    angle = math.radians(float(step.get("angle_deg") or 0.0))
    src_w = float(step["src_width"])
    src_h = float(step["src_height"])
    dst_w = float(step["dst_width"])
    dst_h = float(step["dst_height"])
    cx, cy = dst_w / 2.0, dst_h / 2.0
    dx, dy = x - cx, y - cy
    # PIL rotate is counter-clockwise; invert by rotating clockwise.
    rx = dx * math.cos(angle) + dy * math.sin(angle)
    ry = -dx * math.sin(angle) + dy * math.cos(angle)
    return rx + src_w / 2.0, ry + src_h / 2.0


def _invert_exif(x: float, y: float, step: dict) -> tuple[float, float]:
    orientation = int(step.get("orientation") or 1)
    width = float(step["src_width"])
    height = float(step["src_height"])
    if orientation == 3:
        return width - 1 - x, height - 1 - y
    if orientation == 6:
        return y, width - 1 - x
    if orientation == 8:
        return height - 1 - y, x
    return x, y
