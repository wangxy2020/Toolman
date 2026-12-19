from __future__ import annotations

import math
from .constants import *

from .helpers_03 import _axis_param
from .helpers_03 import _normal_offset
from .helpers_03 import _point_on
from .helpers_03 import _wall_line
from .helpers_05 import _wall_thickness
from .helpers_08 import line_matches_door_swing

def merge_overlapping_collinear_walls(walls: list) -> int:
    """Union collinear wall pieces that overlap. Door gaps stay open."""
    merged = 0
    changed = True
    while changed and len(walls) > 1:
        changed = False
        for i, left in enumerate(walls):
            a = _wall_line(left)
            if a is None:
                continue
            for j in range(i + 1, len(walls)):
                right = walls[j]
                b = _wall_line(right)
                if b is None:
                    continue
                if abs(float(left.get("thickness") or 0) - float(right.get("thickness") or 0)) > 40.0:
                    continue
                if abs(a["u"][0] * b["u"][1] - a["u"][1] * b["u"][0]) > 0.08:
                    continue
                if abs(_normal_offset(a, b["p"])) > 25.0:
                    continue
                t0 = _axis_param(a, b["p"])
                t1 = _axis_param(a, _point_on(b, b["len"]))
                lo, hi = min(t0, t1), max(t0, t1)
                overlap = min(a["len"], hi) - max(0.0, lo)
                if overlap <= 1.0:
                    continue
                start = min(0.0, lo)
                end = max(a["len"], hi)
                p0 = _point_on(a, start)
                p1 = _point_on(a, end)
                left["path"] = [[round(p0[0], 1), round(p0[1], 1), 0.0], [round(p1[0], 1), round(p1[1], 1), 0.0]]
                left["thickness"] = max(float(left.get("thickness") or 0), float(right.get("thickness") or 0))
                walls.pop(j)
                merged += 1
                changed = True
                break
            if changed:
                break
    return merged

def _span_on(base: dict, other: dict) -> tuple:
    return tuple(sorted((_axis_param(base, other["p"]), _axis_param(base, _point_on(other, other["len"])))))

def absorb_sliver_walls(walls: list) -> list:
    """Drop walls thinner than any real wall that sit inside a thicker wall's band.

    Window frames, sills and finish lines drawn on the wall layer pair into
    thin strips; inside a thicker wall (or in the gap between two collinear
    pieces of one) they would host openings and block door/window bridging.
    """
    absorbed = []
    for thin in list(walls):
        t_thin = _wall_thickness(thin)
        if t_thin >= WALL_SLIVER_MM:
            continue
        line = _wall_line(thin)
        if line is None:
            continue
        mid = _point_on(line, line["len"] / 2.0)
        before = after = covered = False
        for thick in walls:
            if thick is thin:
                continue
            t_thick = _wall_thickness(thick)
            if t_thick < t_thin + 40.0:
                continue
            other = _wall_line(thick)
            if other is None:
                continue
            if abs(line["u"][0] * other["u"][1] - line["u"][1] * other["u"][0]) > WALL_FACE_PARALLEL_SIN:
                continue
            if abs(_normal_offset(other, mid)) + t_thin / 2.0 > t_thick / 2.0 + 15.0:
                continue
            s0, s1 = _span_on(line, other)
            if min(line["len"], s1) - max(0.0, s0) >= 0.5 * line["len"]:
                covered = True
                break
            if s1 <= 1.0 and s1 >= -DOOR_GAP_MAX_MM:
                before = True
            if s0 >= line["len"] - 1.0 and s0 <= line["len"] + DOOR_GAP_MAX_MM:
                after = True
        if covered or (before and after):
            absorbed.append(
                {"wall_id": thin.get("wall_id"), "path": thin.get("path"), "thickness": t_thin}
            )
            walls.remove(thin)
    return absorbed

def align_opening_walls_to_neighbors(walls: list, openings: list) -> list:
    """Put a wall that hosts openings on the line and thickness of the wall it continues.

    A window or door span drawn with slightly different face lines would
    otherwise model as a jog in an otherwise straight wall.
    """
    hosts = {o.get("host_wall") for o in openings or [] if o.get("host_wall")}
    aligned = []
    for wall in walls:
        if wall.get("wall_id") not in hosts:
            continue
        line = _wall_line(wall)
        if line is None:
            continue
        thickness = _wall_thickness(wall)
        best = None
        for other_wall in walls:
            if other_wall is wall:
                continue
            other = _wall_line(other_wall)
            if other is None or other["len"] <= line["len"] * 0.5:
                continue
            if abs(line["u"][0] * other["u"][1] - line["u"][1] * other["u"][0]) > WALL_FACE_PARALLEL_SIN:
                continue
            offset = _normal_offset(other, line["p"])
            other_thickness = _wall_thickness(other_wall)
            if abs(offset) < 0.5 and abs(other_thickness - thickness) < 0.5:
                continue
            if abs(offset) > WALL_ALIGN_OFFSET_MM or abs(other_thickness - thickness) > WALL_ALIGN_THICKNESS_MM:
                continue
            s0, s1 = _span_on(other, line)
            gap = max(s0 - other["len"], -s1, 0.0)
            if gap > 30.0 or min(other["len"], s1) - max(0.0, s0) > 30.0:
                continue
            if best is None or other["len"] > best[0]:
                best = (other["len"], other_wall, other, offset, other_thickness)
        if best is None:
            continue
        _len, neighbor, other, offset, other_thickness = best
        start = _point_on(other, _axis_param(other, line["p"]))
        end = _point_on(other, _axis_param(other, _point_on(line, line["len"])))
        aligned.append(
            {
                "wall_id": wall.get("wall_id"),
                "neighbor": neighbor.get("wall_id"),
                "moved_mm": round(abs(offset), 1),
                "thickness_from": thickness,
                "thickness_to": other_thickness,
            }
        )
        wall["path"] = [
            [round(start[0], 1), round(start[1], 1), 0.0],
            [round(end[0], 1), round(end[1], 1), 0.0],
        ]
        wall["thickness"] = other_thickness
        wall["aligned_to_wall"] = neighbor.get("wall_id")
    return aligned

def join_wall_ends_to_crossing_walls(walls: list, tol_mm: float = 250.0) -> int:
    """Extend a wall end to the crossing wall centerline when the corner stops short.

    Paired centerlines can stop on the outer face, about half a wall thickness
    away from the neighbour. The solid then shows a gap at the corner.
    """
    lines = []
    for wall in walls:
        line = _wall_line(wall) if isinstance(wall, dict) else None
        if line is not None:
            lines.append((wall, line))
    moved = 0
    for wall, line in lines:
        path = wall.get("path") or []
        if len(path) < 2:
            continue
        proposed = [
            [float(path[0][0]), float(path[0][1]), path[0][2] if len(path[0]) > 2 else 0.0],
            [float(path[-1][0]), float(path[-1][1]), path[-1][2] if len(path[-1]) > 2 else 0.0],
        ]
        for end_index in (0, 1):
            point = (proposed[end_index][0], proposed[end_index][1])
            hits = []
            for other, other_line in lines:
                if other is wall:
                    continue
                cross = line["u"][0] * other_line["u"][1] - line["u"][1] * other_line["u"][0]
                if abs(cross) < 0.2:
                    continue
                # Intersection of the two infinite centerlines.
                dx = other_line["p"][0] - line["p"][0]
                dy = other_line["p"][1] - line["p"][1]
                t = (dx * other_line["u"][1] - dy * other_line["u"][0]) / cross
                hit = (line["p"][0] + line["u"][0] * t, line["p"][1] + line["u"][1] * t)
                gap = math.hypot(hit[0] - point[0], hit[1] - point[1])
                if gap > tol_mm:
                    continue
                other_t = (hit[0] - other_line["p"][0]) * other_line["u"][0] + (hit[1] - other_line["p"][1]) * other_line["u"][1]
                if other_t < -tol_mm or other_t > other_line["len"] + tol_mm:
                    continue
                hits.append((gap, hit, other_line["len"]))
            if not hits:
                continue
            # A thickness end-cap is shorter than a real wall. Stopping on that
            # cap leaves the host short of the crossing wall behind it.
            long_hits = [item for item in hits if item[2] >= 300.0]
            pool = long_hits or hits
            if any(gap <= 1.0 and length >= 300.0 for gap, _hit, length in hits):
                continue
            gap, hit, _length = min(pool, key=lambda item: item[0])
            if gap <= 1.0:
                continue
            proposed[end_index][0] = hit[0]
            proposed[end_index][1] = hit[1]
        length = math.hypot(proposed[1][0] - proposed[0][0], proposed[1][1] - proposed[0][1])
        if length < 50.0:
            continue
        if proposed[0][:2] != [float(path[0][0]), float(path[0][1])] or proposed[1][:2] != [float(path[-1][0]), float(path[-1][1])]:
            path[0] = [round(proposed[0][0], 1), round(proposed[0][1], 1), proposed[0][2]]
            path[-1] = [round(proposed[1][0], 1), round(proposed[1][1], 1), proposed[1][2]]
            wall["path"] = path
            moved += 1
    return moved


def refresh_hosted_opening_offsets(walls: list, openings: list) -> int:
    """Recompute opening offsets after a host wall path moves.

    Hosting runs before corner joins. A later join changes the wall start, and
    the old offset then hangs past the wall end, so import shrinks the door.
    """
    walls_by_id = {wall.get("wall_id"): wall for wall in walls if isinstance(wall, dict)}
    updated = 0
    for opening in openings or []:
        if not isinstance(opening, dict):
            continue
        wall = walls_by_id.get(opening.get("host_wall"))
        center = opening.get("center")
        line = _wall_line(wall) if wall else None
        if line is None or not isinstance(center, (list, tuple)) or len(center) < 2:
            continue
        try:
            width = float(opening.get("width") or 0.0)
        except (TypeError, ValueError):
            continue
        if width <= 0.0:
            continue
        along = _axis_param(line, (float(center[0]), float(center[1])))
        offset = along - width / 2.0
        offset = max(0.0, min(max(0.0, line["len"] - width), offset))
        rounded = round(offset, 1)
        if opening.get("offset") != rounded:
            opening["offset"] = rounded
            updated += 1
    return updated


def door_leaf_thickness_pairs(door_lines: list) -> list:
    """Measure leaf thickness from the two parallel edges of a swung door leaf."""
    lines = []
    for door in door_lines or []:
        path = door.get("path") if isinstance(door, dict) else None
        if not isinstance(path, list) or len(path) < 2 or door.get("kind") == "circle":
            continue
        x1, y1 = float(path[0][0]), float(path[0][1])
        x2, y2 = float(path[-1][0]), float(path[-1][1])
        length = math.hypot(x2 - x1, y2 - y1)
        if length < 200.0:
            continue
        lines.append((x1, y1, x2, y2, length))
    pairs = []
    for index, left in enumerate(lines):
        lux = (left[2] - left[0]) / left[4]
        luy = (left[3] - left[1]) / left[4]
        for right in lines[index + 1 :]:
            if abs(left[4] - right[4]) > max(30.0, 0.08 * max(left[4], right[4])):
                continue
            rux = (right[2] - right[0]) / right[4]
            ruy = (right[3] - right[1]) / right[4]
            if abs(lux * ruy - luy * rux) > 0.08:
                continue
            mx = (right[0] + right[2]) / 2.0
            my = (right[1] + right[3]) / 2.0
            spacing = abs((mx - left[0]) * (-luy) + (my - left[1]) * lux)
            if not DOOR_LEAF_THICKNESS_MIN_MM <= spacing <= DOOR_LEAF_THICKNESS_MAX_MM:
                continue
            t0 = (right[0] - left[0]) * lux + (right[1] - left[1]) * luy
            t1 = (right[2] - left[0]) * lux + (right[3] - left[1]) * luy
            overlap = min(left[4], max(t0, t1)) - max(0.0, min(t0, t1))
            if overlap < 0.7 * min(left[4], right[4]):
                continue
            pairs.append(
                {
                    "thickness_mm": round(spacing, 1),
                    "mid": (
                        ((left[0] + left[2]) / 2.0 + (right[0] + right[2]) / 2.0) / 2.0,
                        ((left[1] + left[3]) / 2.0 + (right[1] + right[3]) / 2.0) / 2.0,
                    ),
                    "ends": (
                        (left[0], left[1]),
                        (left[2], left[3]),
                        (right[0], right[1]),
                        (right[2], right[3]),
                    ),
                }
            )
    return pairs


def assign_door_leaf_thickness(openings: list, pairs: list, swing_arcs: list) -> int:
    """Note the drawn leaf thickness on each hosted door.

    Drafters draw leaves anywhere from 40 to 100 mm; the model builds every leaf
    at the standard thickness, so the drawn value is reported, not built.
    """
    assigned = 0
    for opening in openings or []:
        if not isinstance(opening, dict) or opening.get("type") != "door":
            continue
        center = opening.get("center")
        width = opening.get("width")
        if not isinstance(center, (list, tuple)) or len(center) < 2 or not isinstance(width, (int, float)):
            continue
        hinges = []
        for arc in swing_arcs or []:
            hinge = arc.get("hinge") if isinstance(arc, dict) else None
            if not hinge:
                continue
            if math.hypot(float(hinge[0]) - float(center[0]), float(hinge[1]) - float(center[1])) <= float(width) / 2.0 + 200.0:
                hinges.append((float(hinge[0]), float(hinge[1])))
        best = None
        for pair in pairs or []:
            mid = pair.get("mid")
            if not mid:
                continue
            dist = math.hypot(float(mid[0]) - float(center[0]), float(mid[1]) - float(center[1]))
            if dist > float(width) + 200.0:
                continue
            if hinges:
                ends = pair.get("ends") or ()
                if not any(
                    math.hypot(float(end[0]) - hinge[0], float(end[1]) - hinge[1]) <= 100.0
                    for end in ends
                    for hinge in hinges
                ):
                    continue
            if best is None or dist < best[0]:
                best = (dist, pair)
        if best is None:
            continue
        opening["drawn_leaf_thickness_mm"] = float(best[1]["thickness_mm"])
        assigned += 1
    return assigned


def drop_door_leaf_window_spans(window_geoms: list, swing_arcs: list, door_geoms: list) -> list:
    """Door leaves share the 门窗 layer with windows. A swung leaf is not a window."""
    kept = []
    door_paths = []
    for door in door_geoms or []:
        path = door.get("path") if isinstance(door, dict) else None
        if isinstance(path, list) and len(path) >= 2:
            door_paths.append(path)
    for window in window_geoms or []:
        path = window.get("path") if isinstance(window, dict) else None
        if not isinstance(path, list) or len(path) < 2:
            kept.append(window)
            continue
        x1, y1 = float(path[0][0]), float(path[0][1])
        x2, y2 = float(path[-1][0]), float(path[-1][1])
        if line_matches_door_swing(x1, y1, x2, y2, swing_arcs):
            continue
        if any(
            math.hypot(x1 - float(door[0][0]), y1 - float(door[0][1])) <= 40.0
            and math.hypot(x2 - float(door[-1][0]), y2 - float(door[-1][1])) <= 40.0
            or math.hypot(x1 - float(door[-1][0]), y1 - float(door[-1][1])) <= 40.0
            and math.hypot(x2 - float(door[0][0]), y2 - float(door[0][1])) <= 40.0
            for door in door_paths
        ):
            continue
        kept.append(window)
    return kept


def dedupe_door_geoms(doors: list) -> list:
    kept = []
    for door in doors:
        path = door.get("path") if isinstance(door, dict) else None
        if not isinstance(path, list) or len(path) < 2:
            kept.append(door)
            continue
        mx = (float(path[0][0]) + float(path[1][0])) / 2.0
        my = (float(path[0][1]) + float(path[1][1])) / 2.0
        if any(
            isinstance(other.get("path"), list)
            and len(other["path"]) >= 2
            and math.hypot(
                mx - (float(other["path"][0][0]) + float(other["path"][1][0])) / 2.0,
                my - (float(other["path"][0][1]) + float(other["path"][1][1])) / 2.0,
            )
            <= 150.0
            for other in kept
            if isinstance(other, dict)
        ):
            continue
        kept.append(door)
    return kept

def assign_door_swings(wall_list: list, openings: list, swing_arcs: list) -> int:
    """Set hinge side and opening side from the drawn quarter-circle door swing.

    The arc centre is the hinge; the end that leaves the wall is the open leaf.
    swing_direction/open_side follow the bridge: "left" hinges at the opening
    start, "normal" opens toward the wall path's left-hand normal.
    """
    walls_by_id = {wall["wall_id"]: wall for wall in wall_list}
    assigned = 0
    for opening in openings:
        if opening.get("type") != "door":
            continue
        wall = walls_by_id.get(opening.get("host_wall"))
        line = _wall_line(wall) if wall else None
        if line is None:
            continue
        reach = float(wall.get("thickness") or 120.0) / 2.0 + 100.0
        if not isinstance(opening.get("width"), (int, float)):
            continue
        start, width = float(opening["offset"]), float(opening["width"])
        best = None
        half_leaf_sides = set()
        for arc in swing_arcs:
            hinge = arc["hinge"]
            radius = float(arc["radius"])
            low, high = DOOR_SWING_RADIUS_RATIO
            if abs(_normal_offset(line, hinge)) > reach or not low * width <= radius <= high * width:
                continue
            t_hinge = _axis_param(line, hinge)
            jamb_dist, hinge_side = min((abs(t_hinge - start), "left"), (abs(t_hinge - start - width), "right"))
            if jamb_dist > DOOR_SWING_JAMB_TOL_MM:
                continue
            leaf_end = max(arc["ends"], key=lambda point: abs(_normal_offset(line, point)))
            closed_end = min(arc["ends"], key=lambda point: abs(_normal_offset(line, point)))
            leaf_offset = _normal_offset(line, leaf_end) - _normal_offset(line, hinge)
            if abs(leaf_offset) < 0.5 * radius or abs(_normal_offset(line, closed_end)) > reach:
                continue
            if radius < DOOR_HALF_LEAF_RATIO * width:
                half_leaf_sides.add(hinge_side)
            score = jamb_dist + 0.2 * abs(radius - width)
            if best is None or score < best[0]:
                best = (score, hinge_side, "normal" if leaf_offset > 0 else "opposite", arc.get("source"), radius)
        if best is None:
            continue
        _score, hinge_side, open_side, source, radius = best
        opening["swing_direction"] = hinge_side
        opening["open_side"] = open_side
        opening["swing_source"] = source or "drawn_door_arc"
        if radius < DOOR_HALF_LEAF_RATIO * width:
            opening["drawn_leaf_mm"] = round(radius, 1)
            if len(half_leaf_sides) == 2:
                opening["double_leaf"] = True
        assigned += 1
    return assigned

def _subtract_spans(span: tuple, taken: list) -> list:
    pieces = [span]
    for t0, t1 in taken:
        next_pieces = []
        for a, b in pieces:
            if t1 <= a or t0 >= b:
                next_pieces.append((a, b))
                continue
            if t0 > a:
                next_pieces.append((a, t0))
            if t1 < b:
                next_pieces.append((t1, b))
        pieces = next_pieces
    return pieces

def _near_any_line(point: tuple, lines: list, skip: dict, tol: float = 30.0) -> bool:
    for other in lines:
        if other is skip:
            continue
        t = _axis_param(other, point)
        if -tol <= t <= other["len"] + tol and abs(_normal_offset(other, point)) <= tol:
            return True
    return False

