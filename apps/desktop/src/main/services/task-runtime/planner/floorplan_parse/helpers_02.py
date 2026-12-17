from __future__ import annotations

import math
import re
from collections import Counter
from .constants import *
from .opening_width import resolve_opening_width

def bbox_gap(a, b) -> float:
    ax0, ay0, ax1, ay1 = a
    bx0, by0, bx1, by1 = b
    dx = max(0.0, bx0 - ax1, ax0 - bx1)
    dy = max(0.0, by0 - ay1, ay0 - by1)
    return math.hypot(dx, dy)

def wall_path_len(wall: dict) -> float:
    path = wall.get("path") or []
    if len(path) < 2:
        return 0.0
    return math.hypot(float(path[1][0]) - float(path[0][0]), float(path[1][1]) - float(path[0][1]))

def wall_angle_deg(wall: dict) -> float | None:
    path = wall.get("path") or []
    if len(path) < 2:
        return None
    return math.degrees(
        math.atan2(float(path[1][1]) - float(path[0][1]), float(path[1][0]) - float(path[0][0]))
    )

def angle_delta_deg(a: float, b: float) -> float:
    delta = abs(a - b) % 180.0
    return min(delta, 180.0 - delta)

def project_offset_on_wall(wall: dict, x: float, y: float):
    path = wall.get("path") or []
    if len(path) < 2:
        return None, None, None
    x1, y1 = float(path[0][0]), float(path[0][1])
    x2, y2 = float(path[1][0]), float(path[1][1])
    dx, dy = x2 - x1, y2 - y1
    length = math.hypot(dx, dy)
    if length < 1e-6:
        return None, None, None
    raw_t = ((x - x1) * dx + (y - y1) * dy) / (length * length)
    t = max(0.0, min(1.0, raw_t))
    px, py = x1 + t * dx, y1 + t * dy
    dist = math.hypot(x - px, y - py)
    return round(t * length, 1), dist, raw_t

def opening_host_candidates(
    wall_list: list,
    x: float,
    y: float,
    *,
    max_host_dist: float = HOST_MAX_DIST_MM,
    opening_dir_deg: float | None = None,
    opening_width: float = 0.0,
) -> list[dict]:
    """Score host walls by projection, fit, and (for doors) parallel opening direction."""
    candidates: list[dict] = []
    for wall in wall_list:
        offset, dist, raw_t = project_offset_on_wall(wall, x, y)
        if offset is None or dist is None or raw_t is None or dist > max_host_dist:
            continue
        wlen = wall_path_len(wall)
        if opening_width and wlen + 1.0 < opening_width:
            continue
        score_dist = float(dist)
        if raw_t < 0.02 or raw_t > 0.98:
            score_dist += 120.0
        if opening_dir_deg is not None:
            wall_dir = wall_angle_deg(wall)
            if wall_dir is None or angle_delta_deg(wall_dir, opening_dir_deg) > DOOR_PARALLEL_TOL_DEG:
                continue
        candidates.append(
            {
                "wall": wall,
                "wall_id": wall.get("wall_id"),
                "offset": offset,
                "dist": float(dist),
                "score_dist": score_dist,
                "raw_t": raw_t,
            }
        )
    candidates.sort(key=lambda item: (item["score_dist"], item["dist"]))
    return candidates

def choose_opening_host(candidates: list[dict]) -> tuple[dict | None, bool]:
    if not candidates:
        return None, False
    best = candidates[0]
    ambiguous = (
        len(candidates) > 1
        and (candidates[1]["score_dist"] - best["score_dist"]) <= HOST_AMBIGUITY_MM
    )
    return best, ambiguous

def window_mark_heights(mark: dict | None) -> tuple:
    """窗下 is the sill, 窗中 the glazed opening, 窗上 the wall left above it."""
    mark = mark or {}
    sill = mark.get("sill_mm")
    center = mark.get("center_mm")
    sill_h = float(sill) if isinstance(sill, (int, float)) else None
    height = float(center) if isinstance(center, (int, float)) and center > 0 else None
    return sill_h, height

def host_openings_from_candidates(wall_list, door_list, win_list, max_host_dist=HOST_MAX_DIST_MM):
    """Attach door/window candidates using projection + direction, not nearest-wall only."""
    hosted = []
    if not wall_list:
        return hosted
    for index, door in enumerate(door_list or []):
        path = door.get("path")
        if not isinstance(path, list) or len(path) < 2:
            continue
        mx = (float(path[0][0]) + float(path[1][0])) / 2.0
        my = (float(path[0][1]) + float(path[1][1])) / 2.0
        door_dir = math.degrees(
            math.atan2(float(path[1][1]) - float(path[0][1]), float(path[1][0]) - float(path[0][0]))
        )
        measured = float(door.get("length_mm") or math.hypot(
            path[1][0] - path[0][0], path[1][1] - path[0][1]
        ))
        symbol_kind = "door_leaf" if door.get("kind") == "line" else "opening_geometry"
        width_info = resolve_opening_width(
            measured,
            mark_width=door.get("mark_width_mm"),
            symbol_kind=symbol_kind,
        )
        width = float(width_info["width"] or measured)
        candidates = opening_host_candidates(
            wall_list,
            mx,
            my,
            max_host_dist=max_host_dist,
            opening_dir_deg=door_dir,
            opening_width=width,
        )
        best, ambiguous = choose_opening_host(candidates)
        if best is None:
            continue
        wall = best["wall"]
        wlen = wall_path_len(wall)
        offset = max(0.0, min(max(0.0, wlen - width), float(best["offset"]) - width / 2.0))
        door_gap = next(
            (
                gap
                for gap in wall.get("opening_gaps", [])
                if gap[0] - 1.0 <= float(best["offset"]) <= gap[1] + 1.0
            ),
            None,
        )
        if door_gap is not None:
            gap_width = float(door_gap[1]) - float(door_gap[0])
            width_info = resolve_opening_width(
                measured,
                gap_width=gap_width,
                mark_width=door.get("mark_width_mm"),
                symbol_kind=symbol_kind,
            )
            width = float(width_info["width"] or gap_width)
            if str(width_info["width_source"]).startswith("wall_gap"):
                offset = float(door_gap[0])
            else:
                offset = max(0.0, min(max(0.0, wlen - width), float(best["offset"]) - width / 2.0))
        elif not 0.0 <= float(best["raw_t"]) <= 1.0:
            continue
        if any(
            other["host_wall"] == wall["wall_id"]
            and other["type"] == "door"
            and min(other["offset"] + other["width"], offset + width) - max(other["offset"], offset)
            > 0.5 * min(other["width"], width)
            for other in hosted
        ):
            continue
        item = {
            "opening_id": f"door_{index + 1:03d}",
            "type": "door",
            "host_wall": wall["wall_id"],
            "offset": round(offset, 1),
            "width": round(width, 1),
            "height": None,
            "height_source": "unknown",
            "sill_height": 0.0,
            "confidence": 0.28 if width_info["needs_confirmation"] else (0.35 if ambiguous else 0.62),
            "center": [round(mx, 1), round(my, 1), 0.0],
            "source": "door_geometry_hosted",
            "width_source": width_info["width_source"],
            "measured_width": width_info["measured_width"],
            "gap_width": width_info["gap_width"],
            "mark_width": width_info["mark_width"],
            "nearest_room": door.get("nearest_room"),
            "host_status": "ambiguous" if ambiguous else "hosted",
            "needs_confirmation": bool(ambiguous or width_info["needs_confirmation"]),
            "host_candidates": [c["wall_id"] for c in candidates[:3]],
        }
        hosted.append(item)
    for index, win in enumerate(win_list or []):
        x, y = win.get("x"), win.get("y")
        if x is None or y is None:
            continue
        candidates = opening_host_candidates(
            wall_list,
            float(x),
            float(y),
            max_host_dist=max_host_dist,
            opening_width=win.get("width_mm"),
        )
        best, ambiguous = choose_opening_host(candidates)
        if best is None:
            continue
        wall = best["wall"]
        sill_h, height = window_mark_heights(win)
        gap = next(
            (
                item
                for item in wall.get("opening_gaps", [])
                if item[0] - 1.0 <= float(best["offset"]) <= item[1] + 1.0
            ),
            None,
        )
        width_info = resolve_opening_width(
            win.get("width_mm"),
            gap_width=(float(gap[1]) - float(gap[0])) if gap is not None else None,
            mark_width=win.get("mark_width_mm"),
            symbol_kind="window_mark",
        )
        width = width_info["width"]
        wlen = wall_path_len(wall)
        span = float(width) if isinstance(width, (int, float)) else 0.0
        offset = max(0.0, min(max(0.0, wlen - span), float(best["offset"]) - span / 2.0))
        hosted.append(
            {
                "opening_id": f"window_{index + 1:03d}",
                "type": "window",
                "host_wall": wall["wall_id"],
                "offset": round(offset, 1),
                "width": width,
                "height": None if height is None else round(height, 1),
                "sill_height": None if sill_h is None else round(sill_h, 1),
                "height_source": "window_marks" if height is not None else "unknown",
                "confidence": 0.24 if width is None else (0.32 if ambiguous else 0.55),
                "center": [round(float(x), 1), round(float(y), 1), 0.0],
                "source": "window_mark_hosted",
                "width_source": width_info["width_source"],
                "measured_width": width_info["measured_width"],
                "gap_width": width_info["gap_width"],
                "mark_width": width_info["mark_width"],
                "nearest_room": win.get("nearest_room"),
                "host_status": "ambiguous" if ambiguous else "hosted",
                "needs_confirmation": bool(ambiguous or width_info["needs_confirmation"]),
                "host_candidates": [c["wall_id"] for c in candidates[:3]],
            }
        )
    return hosted

def entity_display_name(entity_id: str) -> str:
    """wall_017 → 墙_017 (a legacy import_NNN_ prefix is dropped); unknown ids pass through."""
    m = re.match(r"^(?:import_\d+_)?([a-z]+)_(\d+)$", str(entity_id or ""))
    if not m or m.group(1) not in ENTITY_NAME_PREFIX:
        return str(entity_id or "")
    return f"{ENTITY_NAME_PREFIX[m.group(1)]}_{m.group(2)}"

def finalize_entity_names(walls: list, openings: list) -> None:
    """Number openings consecutively per kind and give walls/openings the one name used everywhere."""
    counters = Counter()
    for opening in openings:
        kind = OPENING_ID_KIND.get(opening.get("type"), "passage")
        counters[kind] += 1
        opening["opening_id"] = f"{kind}_{counters[kind]:03d}"
        opening["name"] = entity_display_name(opening["opening_id"])
    for wall in walls:
        wall["name"] = entity_display_name(wall["wall_id"])

