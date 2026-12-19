from __future__ import annotations

import math
from pathlib import Path
from typing import Optional
from .constants import *

from .helpers_06 import _issue_matches
from .helpers_04 import _point_to_wall_distance
from .helpers_03 import _wall_line

def accept_corrected_issues(issues: list, corrections: list) -> int:
    accepted = 0
    for correction in corrections:
        if correction.get("op") != "accept_issue":
            continue
        match = correction.get("match") if isinstance(correction.get("match"), dict) else {}
        if not match:
            continue
        for issue in issues:
            if issue.get("severity") != "info" and _issue_matches(issue, match):
                issue["severity"] = "info"
                issue["accepted"] = True
                issue["accepted_note"] = correction.get("note")
                accepted += 1
    return accepted

def _arc_geometry(arc):
    """(center, start, end, radius, sweep°) of an ARC in WCS; mirrored (OCS z<0) arcs included."""
    try:
        center = arc.ocs().to_wcs(arc.dxf.center)
        sweep = (float(arc.dxf.end_angle) - float(arc.dxf.start_angle)) % 360.0
        return center, arc.start_point, arc.end_point, float(arc.dxf.radius), sweep
    except Exception:
        return None

def _has_bulge(polyline) -> bool:
    try:
        if polyline.dxftype() == "LWPOLYLINE":
            return any(abs(float(point[2])) > 1e-9 for point in polyline.get_points("xyb"))
        return bool(polyline.is_2d_polyline) and any(
            abs(float(vertex.dxf.bulge or 0.0)) > 1e-9 for vertex in polyline.vertices
        )
    except Exception:
        return False

def iter_drawn_arcs(entities, depth: int = 0):
    """Yield every drawn arc: ARC entities and bulge segments of (LW)POLYLINEs, inside blocks too."""
    for entity in entities:
        kind = entity.dxftype()
        parts = []
        if kind == "ARC":
            parts = [entity]
        elif kind in ("LWPOLYLINE", "POLYLINE") and _has_bulge(entity):
            try:
                parts = [part for part in entity.virtual_entities() if part.dxftype() == "ARC"]
            except Exception:
                continue
        elif kind == "INSERT" and depth < 2:
            try:
                nested = list(entity.virtual_entities())
            except Exception:
                continue
            yield from iter_drawn_arcs(nested, depth + 1)
            continue
        for part in parts:
            geometry = _arc_geometry(part)
            if geometry is not None:
                yield geometry

def parse_marked_mm(number: str, unit: Optional[str] = None) -> float:
    """Read a drawing length that may be written in millimetres or metres."""
    value = float(number)
    label = (unit or "").strip().lower()
    if label in {"m", "米"} or (not label and 0 < value < 20):
        return round(value * 1000.0, 1)
    return round(value, 1)

def normalize_drawing_key(value: str) -> str:
    return Path(str(value or "").strip()).name.casefold()

def drawing_matches_request(path: Path, requested: str) -> bool:
    key = normalize_drawing_key(requested)
    if not key:
        return False
    requested_suffix = Path(key).suffix.lower()
    path_suffix = path.suffix.lower()
    vector_ext = {".dwg", ".dxf"}
    raster_ext = {".png", ".jpg", ".jpeg", ".webp", ".tif", ".tiff", ".bmp", ".pdf"}
    # floorplan.dwg must not match a preview image named final_floorplan_design.png.
    if requested_suffix in vector_ext and path_suffix not in vector_ext:
        return False
    if requested_suffix in raster_ext and path_suffix not in raster_ext:
        return False
    stem = Path(key).stem
    name = path.name.casefold()
    path_stem = path.stem.casefold()
    return name == key or path_stem == stem or (stem and (stem in path_stem or path_stem in stem))

def wall_face_is_door_leaf(wall: dict, swings: list) -> bool:
    """Door leaves drawn on the wall layer are diagonal marks, not wall solids."""
    path = wall.get("path") if isinstance(wall, dict) else None
    if not isinstance(path, list) or len(path) < 2:
        return False
    x1, y1 = float(path[0][0]), float(path[0][1])
    x2, y2 = float(path[1][0]), float(path[1][1])
    length = math.hypot(x2 - x1, y2 - y1)
    if length < 400.0 or length > 1600.0:
        return False
    angle = abs(math.degrees(math.atan2(y2 - y1, x2 - x1))) % 90.0
    if min(angle, 90.0 - angle) < 8.0:
        return False
    mx, my = (x1 + x2) / 2.0, (y1 + y2) / 2.0
    for swing in swings or []:
        hinge = swing.get("hinge") if isinstance(swing, dict) else None
        radius = float(swing.get("radius") or 0.0) if isinstance(swing, dict) else 0.0
        if not hinge or radius <= 0:
            continue
        if length > radius * 1.45:
            continue
        if math.hypot(mx - float(hinge[0]), my - float(hinge[1])) <= radius * 1.7:
            return True
    return False

def door_leaf_hinge_and_free(x1: float, y1: float, x2: float, y2: float, swings: list):
    for swing in swings or []:
        point = swing.get("hinge") if isinstance(swing, dict) else None
        if not point:
            continue
        d1 = math.hypot(x1 - float(point[0]), y1 - float(point[1]))
        d2 = math.hypot(x2 - float(point[0]), y2 - float(point[1]))
        if min(d1, d2) > 90.0:
            continue
        hinge = (x1, y1) if d1 <= d2 else (x2, y2)
        free = (x2, y2) if d1 <= d2 else (x1, y1)
        return hinge, free
    return None

def door_leaf_free_end_wall_distance(x1: float, y1: float, x2: float, y2: float, swings: list, walls: list) -> float:
    """Closed leaves end on the opposite jamb; open leaves end in the room."""
    ends = door_leaf_hinge_and_free(x1, y1, x2, y2, swings)
    if ends is None:
        return 1e9
    _hinge, free = ends
    length = math.hypot(x2 - x1, y2 - y1)
    if length < 100.0:
        return 1e9
    ux, uy = (x2 - x1) / length, (y2 - y1) / length
    best = 1e9
    for wall in walls or []:
        line = _wall_line(wall)
        if line is None:
            continue
        if abs(ux * line["u"][0] + uy * line["u"][1]) < 0.85:
            continue
        best = min(best, _point_to_wall_distance(free[0], free[1], wall))
    return best

def door_candidates_from_swings(walls: list, swings: list) -> list:
    """One closed-leaf span per wall-plan swing: hinge to the jamb that sits on a wall."""
    doors = []
    for swing in swings or []:
        if not isinstance(swing, dict):
            continue
        if swing.get("source") not in (None, "wall_plan"):
            continue
        hinge = swing.get("hinge")
        ends = swing.get("ends") or []
        if not hinge or len(ends) < 1:
            continue
        best = None
        for end in ends:
            dist = door_leaf_free_end_wall_distance(
                float(hinge[0]),
                float(hinge[1]),
                float(end[0]),
                float(end[1]),
                [swing],
                walls,
            )
            if dist > 220.0:
                continue
            if best is None or dist < best[0]:
                best = (dist, end)
        if best is None:
            continue
        closed = best[1]
        width = math.hypot(float(closed[0]) - float(hinge[0]), float(closed[1]) - float(hinge[1]))
        if width < 400.0:
            continue
        doors.append(
            {
                "kind": "swing",
                "layer": "门",
                "path": [
                    [float(hinge[0]), float(hinge[1]), 0.0],
                    [float(closed[0]), float(closed[1]), 0.0],
                ],
                "length_mm": round(width, 1),
                "nearest_room": None,
            }
        )
    return doors

def closed_door_leaf_on_wall(x1: float, y1: float, x2: float, y2: float, swings: list, walls: list) -> bool:
    return door_leaf_free_end_wall_distance(x1, y1, x2, y2, swings, walls) <= 220.0

def line_matches_door_swing(x1: float, y1: float, x2: float, y2: float, swings: list) -> bool:
    length = math.hypot(x2 - x1, y2 - y1)
    for swing in swings or []:
        hinge = swing.get("hinge") if isinstance(swing, dict) else None
        radius = float(swing.get("radius") or 0.0) if isinstance(swing, dict) else 0.0
        if not hinge or radius <= 0:
            continue
        if abs(length - radius) > max(80.0, radius * 0.15):
            continue
        if min(
            math.hypot(x1 - float(hinge[0]), y1 - float(hinge[1])),
            math.hypot(x2 - float(hinge[0]), y2 - float(hinge[1])),
        ) <= 90.0:
            return True
    return False

def _swing_for_leaf(x1: float, y1: float, x2: float, y2: float, swings: list):
    best = None
    length = math.hypot(x2 - x1, y2 - y1)
    for index, swing in enumerate(swings or []):
        if not isinstance(swing, dict):
            continue
        hinge = swing.get("hinge")
        radius = float(swing.get("radius") or 0.0)
        if not hinge or radius <= 0:
            continue
        if abs(length - radius) > max(80.0, radius * 0.15):
            continue
        dist = min(
            math.hypot(x1 - float(hinge[0]), y1 - float(hinge[1])),
            math.hypot(x2 - float(hinge[0]), y2 - float(hinge[1])),
        )
        # Leaf thickness offsets the drawn edge from the hinge by about 40–80mm.
        if dist > 90.0:
            continue
        if best is None or dist < best[0]:
            best = (dist, index, swing)
    return best


def keep_closed_door_leaves(doors: list, swings: list, walls: list) -> list:
    """When a swing has both a closed leaf and an open leaf, keep the jamb-to-jamb span.

    Door blocks often draw the leaf twice, with the second line offset by the
    leaf thickness. Group those lines by the swing hinge, not by the offset
    endpoint, otherwise the open leaf survives and is hosted as a second door.
    """
    matched: dict[int, list] = {}
    kept = []
    for door in doors:
        path = door.get("path") if isinstance(door, dict) else None
        if not isinstance(path, list) or len(path) < 2 or door.get("kind") == "circle":
            kept.append(door)
            continue
        x1, y1 = float(path[0][0]), float(path[0][1])
        x2, y2 = float(path[1][0]), float(path[1][1])
        hit = _swing_for_leaf(x1, y1, x2, y2, swings)
        if hit is None:
            kept.append(door)
            continue
        _dist, swing_index, swing = hit
        matched.setdefault(swing_index, []).append(
            (door_leaf_free_end_wall_distance(x1, y1, x2, y2, [swing], walls), door)
        )
    for items in matched.values():
        items.sort(key=lambda item: item[0])
        if items[0][0] <= 220.0:
            kept.append(items[0][1])
    return kept

