from __future__ import annotations

import json
import math
from pathlib import Path
from .constants import *

from .helpers_03 import _axis_param
from .helpers_03 import _normal_offset
from .helpers_03 import _point_on
from .helpers_03 import _wall_line
from .helpers_05 import _wall_thickness
from .helpers_06 import JSON_IO_ERRORS, load_json_object, read_json_object

def bridge_door_gaps(walls: list, door_list: list, max_gap: float = DOOR_GAP_MAX_MM) -> int:
    """Close the wall gap a drawn door sits in, and record the door span on that wall.

    CAD leaves the door opening as a gap that ends at a collinear wall piece or
    at a crossing wall. Bridging it keeps the lintel above the door and lets the
    door host inside the gap instead of cutting a second hole into a
    neighbouring wall.
    """
    bridged = 0
    for door in door_list or []:
        path = door.get("path")
        if not isinstance(path, list) or len(path) < 2:
            continue
        door_ends = [(float(path[0][0]), float(path[0][1])), (float(path[1][0]), float(path[1][1]))]
        gap_limit = float(door.get("max_gap") or max_gap)
        center = ((door_ends[0][0] + door_ends[1][0]) / 2.0, (door_ends[0][1] + door_ends[1][1]) / 2.0)
        if any(
            (line := _wall_line(wall)) is not None
            and abs(_normal_offset(line, center)) <= float(wall.get("thickness") or 120.0) / 2.0 + 100.0
            and 0.0 <= _axis_param(line, center) <= line["len"]
            for wall in walls
        ):
            continue
        best = None
        for i, wall_a in enumerate(walls):
            line = _wall_line(wall_a)
            if line is None:
                continue
            thickness = float(wall_a.get("thickness") or 120.0)
            if abs(_normal_offset(line, center)) > thickness / 2.0 + 100.0:
                continue
            reverse = _axis_param(line, center) < 0.0
            if reverse:
                end = _point_on(line, line["len"])
                a = {"p": end, "u": (-line["u"][0], -line["u"][1]), "len": line["len"]}
            else:
                a = line
            t_door = _axis_param(a, center)
            if t_door - a["len"] > gap_limit:
                continue
            for j, wall_b in enumerate(walls):
                if j == i:
                    continue
                b = _wall_line(wall_b)
                if b is None:
                    continue
                b_thickness = float(wall_b.get("thickness") or 120.0)
                cross = a["u"][0] * b["u"][1] - a["u"][1] * b["u"][0]
                if abs(cross) <= WALL_FACE_PARALLEL_SIN:
                    b_offset = abs(_normal_offset(a, b["p"]))
                    if b_offset > (thickness + b_thickness) / 2.0:
                        continue
                    b0, b1 = sorted((_axis_param(a, b["p"]), _axis_param(a, _point_on(b, b["len"]))))
                    if b0 < a["len"] or t_door > b0:
                        continue
                    if abs(b_thickness - thickness) > WALL_ALIGN_THICKNESS_MM or b_offset > WALL_ALIGN_OFFSET_MM:
                        # A different wall continues the line past the gap: the lintel ends where it starts.
                        gap_end, new_end, merge_j = b0, b0, None
                    else:
                        gap_end, new_end, merge_j = b0, b1, j
                elif abs(cross) >= math.sin(math.radians(20.0)):
                    dx, dy = b["p"][0] - a["p"][0], b["p"][1] - a["p"][1]
                    t_hit = (dx * b["u"][1] - dy * b["u"][0]) / cross
                    s_hit = _axis_param(b, _point_on(a, t_hit))
                    reach = thickness / 2.0 + WALL_SNAP_SLACK_MM
                    if not -reach <= s_hit <= b["len"] + reach:
                        continue
                    gap_end = t_hit - b_thickness / 2.0 / abs(cross)
                    if gap_end < t_door:
                        continue
                    new_end, merge_j = t_hit, None
                else:
                    continue
                gap = gap_end - a["len"]
                # On a tie, merging the collinear piece beats stopping at a crossing wall.
                rank = (round(gap), merge_j is None)
                if gap > gap_limit or (best is not None and rank >= (round(best[0]), best[6] is None)):
                    continue
                best = (gap, i, a, reverse, gap_end, new_end, merge_j)
        if best is None:
            continue
        _gap, i, a, reverse, gap_end, new_end, merge_j = best
        wall_a = walls[i]
        old_gaps = [
            [a["len"] - g1, a["len"] - g0] if reverse else [g0, g1]
            for g0, g1 in wall_a.get("opening_gaps", [])
        ]
        if merge_j is not None:
            b = _wall_line(walls[merge_j])
            for s0, s1 in walls[merge_j].get("opening_gaps", []):
                old_gaps.append(
                    sorted((_axis_param(a, _point_on(b, s0)), _axis_param(a, _point_on(b, s1))))
                )
        d0, d1 = sorted(_axis_param(a, point) for point in door_ends)
        d0, d1 = max(d0, a["len"]), min(d1, gap_end)
        if d1 - d0 < 300.0 or door.get("full_gap"):
            d0, d1 = a["len"], gap_end
        start_point = a["p"]
        end_point = _point_on(a, new_end)
        if merge_j is not None:
            b_line = _wall_line(walls[merge_j])
            b_thickness = _wall_thickness(walls[merge_j])
            shift = _normal_offset(a, b_line["p"])
            mismatched = abs(shift) > 0.5 or abs(b_thickness - _wall_thickness(wall_a)) > 0.5
            if mismatched and b_line["len"] > a["len"]:
                # Two jamb pieces of one wall drawn slightly apart: the longer one sets the line.
                start_point = _point_on(a, 0.0, shift)
                end_point = _point_on(a, new_end, shift)
                wall_a["thickness"] = b_thickness
            if mismatched:
                wall_a["bridged_mismatched_jambs"] = True
        wall_a["path"] = [
            [round(start_point[0], 1), round(start_point[1], 1), 0.0],
            [round(end_point[0], 1), round(end_point[1], 1), 0.0],
        ]
        wall_a["opening_gaps"] = [[round(g0, 1), round(g1, 1)] for g0, g1 in old_gaps] + [
            [round(d0, 1), round(d1, 1)]
        ]
        if merge_j is not None:
            walls.pop(merge_j)
        bridged += 1
    for index, wall in enumerate(walls):
        wall["wall_id"] = f"wall_{index + 1:03d}"
    return bridged

def interpretation_is_human_locked(document: dict) -> bool:
    if not isinstance(document, dict):
        return False
    if document.get("locked") is True or document.get("human_approved") is True:
        return True
    origin = str((document.get("source") or {}).get("provenance", {}).get("origin") or "")
    if origin in {"designer_correction", "human", "manual"}:
        return True
    walls = document.get("walls") or []
    if isinstance(walls, dict):
        walls = list(walls.values())
    for wall in walls:
        if not isinstance(wall, dict):
            continue
        if wall.get("locked") is True:
            return True
        wall_origin = str(wall.get("origin") or (wall.get("source") or {}).get("origin") or "")
        if wall_origin in {"designer_correction", "human", "manual"}:
            return True
        if str(wall.get("last_modified_by") or "") in {"designer", "user", "human"}:
            return True
    return False

def write_interpretation_preserving_lock(path: Path, document: dict) -> Path:
    existing = {}
    if path.is_file():
        existing, error = read_json_object(path)
        if error:
            JSON_IO_ERRORS.append(error)
            return path
    target = path
    if interpretation_is_human_locked(existing):
        target = path.with_name("source_interpretation.reparse.json")
    try:
        target.write_text(json.dumps(document, ensure_ascii=False, indent=2), encoding="utf-8")
    except OSError as error:
        JSON_IO_ERRORS.append(f"{target} 写入失败：{error}")
    return target

def existing_vector_interpretation(path: Path) -> bool:
    document = load_json_object(path)
    walls = document.get("walls") or []
    return document.get("strategy") == "vector_full_inventory" and isinstance(walls, list) and len(walls) >= 4

