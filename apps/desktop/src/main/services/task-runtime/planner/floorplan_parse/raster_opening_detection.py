"""Detect openings from gaps between collinear walls. Host only when the gap is clear."""

from __future__ import annotations

import math


def _axis(wall: dict) -> str:
    return str((wall.get("provenance") or {}).get("axis") or "")


def _span(wall: dict) -> tuple[float, float, float]:
    start, end = wall["start_point"], wall["end_point"]
    if _axis(wall) == "h":
        return min(start[0], end[0]), max(start[0], end[0]), (start[1] + end[1]) / 2.0
    return min(start[1], end[1]), max(start[1], end[1]), (start[0] + end[0]) / 2.0


def _kind_from_text(annotations: list[dict], x: float, y: float) -> str:
    for item in annotations:
        text = str(item.get("text") or "")
        bbox = item.get("bbox") or []
        if len(bbox) != 4:
            continue
        cx, cy = (bbox[0] + bbox[2]) / 2.0, (bbox[1] + bbox[3]) / 2.0
        if math.hypot(cx - x, cy - y) > 48:
            continue
        if "门" in text or text[:1].lower() == "d":
            return "door"
        if "窗" in text or text[:1].lower() == "w":
            return "window"
    return "unknown"


def _mark_width(annotations: list[dict], x: float, y: float) -> float | None:
    for item in annotations:
        text = str(item.get("text") or "").lower().replace("mm", "").strip()
        if not text.replace(".", "", 1).isdigit():
            continue
        bbox = item.get("bbox") or []
        if len(bbox) != 4:
            continue
        cx, cy = (bbox[0] + bbox[2]) / 2.0, (bbox[1] + bbox[3]) / 2.0
        if math.hypot(cx - x, cy - y) <= 56:
            return float(text)
    return None


def _symbol(mask, wall: dict, gap0: float, gap1: float) -> tuple[str, list[str]]:
    evidence = ["collinear_gap"]
    if mask is None:
        return "unknown", evidence
    height, width = mask.shape
    axis = _axis(wall)
    mid = (gap0 + gap1) / 2.0
    reach = int(max(12, (gap1 - gap0)))
    hits = 0
    if axis == "h":
        y = int(round(wall["start_point"][1]))
        x = int(round(mid))
        for dy in range(1, reach):
            yy = y + dy
            if 0 <= yy < height and 0 <= x < width and mask[yy, max(0, x - 2) : min(width, x + 3)].any():
                hits += 1
    elif axis == "v":
        x = int(round(wall["start_point"][0]))
        y = int(round(mid))
        for dx in range(1, reach):
            xx = x + dx
            if 0 <= xx < width and 0 <= y < height and mask[max(0, y - 2) : min(height, y + 3), xx].any():
                hits += 1
    if hits >= 4:
        evidence.append("swing_or_leaf_ink")
        return "door", evidence
    return "unknown", evidence


def detect_openings(walls: list[dict], annotations: list[dict], scale: dict | None = None, mask=None, config: dict | None = None) -> list[dict]:
    config = config or {}
    min_gap = float(config.get("opening_min_gap_px") or 8)
    pixel_to_mm = scale.get("pixel_to_mm") if isinstance(scale, dict) and scale.get("usable_for_engineering_mm") else None
    openings = []
    used = set()
    index = 0
    for i, left in enumerate(walls):
        axis = _axis(left)
        if axis not in {"h", "v"}:
            continue
        a0, a1, offset = _span(left)
        for j, right in enumerate(walls):
            if j <= i or _axis(right) != axis:
                continue
            b0, b1, other = _span(right)
            if abs(offset - other) > max(3.0, float(left.get("thickness_px") or 6)):
                continue
            if abs(float(left.get("thickness_px") or 0) - float(right.get("thickness_px") or 0)) > 4:
                continue
            if a1 <= b0:
                gap0, gap1, host_wall = a1, b0, left
            elif b1 <= a0:
                gap0, gap1, host_wall = b1, a0, right
            else:
                continue
            width_px = gap1 - gap0
            if width_px < min_gap:
                continue
            key = (axis, round(offset, 1), round(gap0, 1), round(gap1, 1))
            if key in used:
                continue
            used.add(key)
            index += 1
            if axis == "h":
                cx, cy = (gap0 + gap1) / 2.0, offset
            else:
                cx, cy = offset, (gap0 + gap1) / 2.0
            kind, evidence = _symbol(mask, host_wall, gap0, gap1)
            text_kind = _kind_from_text(annotations, cx, cy)
            if text_kind != "unknown":
                kind = text_kind
                evidence.append("nearby_label")
            hosts = [left["wall_id"], right["wall_id"]]
            item = {
                "id": f"opening_{index:03d}",
                "opening_id": f"opening_{index:03d}",
                "opening_type": kind,
                "type": kind if kind in {"door", "window"} else "opening",
                "geometry": {"center": [round(cx, 2), round(cy, 2)], "span_px": [gap0, gap1]},
                "width": None,
                "width_px": round(width_px, 2),
                "height": None,
                "sill_height": None,
                "host_wall_id": host_wall["wall_id"],
                "host_wall": host_wall["wall_id"],
                "host_candidates": hosts,
                "position_on_wall": round(gap1 - _span(host_wall)[0], 2) if host_wall is left and a1 <= b0 else round(gap0 - _span(host_wall)[0], 2),
                "offset": None,
                "swing_direction": None,
                "adjacent_rooms": [],
                "confidence": 0.58,
                "source": "raster_vision",
                "provenance": {"method": "collinear_wall_gap"},
                "manually_verified": False,
                "needs_confirmation": True,
                "host_status": "hosted",
                "width_source": "estimated_pixel",
                "geometry_source": "wall_gap",
                "dimension_source": "none",
                "validation_status": "pending",
                "evidence": evidence,
                "units": "px",
                "center": [round(cx, 2), round(cy, 2), 0.0],
                "estimated": True,
            }
            marked = _mark_width(annotations, cx, cy)
            if marked is not None:
                item["dimension_source"] = "annotation_text"
                item["mark_width"] = marked
            if pixel_to_mm:
                item["width"] = round(width_px * pixel_to_mm, 1)
                item["offset"] = item["position_on_wall"] * pixel_to_mm
                item["units"] = "mm"
                item["width_source"] = "estimated"
                if marked is not None and abs(marked - item["width"]) <= max(50.0, 0.08 * marked):
                    item["width"] = marked
                    item["width_source"] = "dimension_mark"
                    item["needs_confirmation"] = False
                    item["estimated"] = False
                    item["validation_status"] = "accepted_with_mark"
                elif marked is not None:
                    item["width_source"] = "estimated_mark_conflict"
                    item["needs_confirmation"] = True
            openings.append(item)
    return openings
