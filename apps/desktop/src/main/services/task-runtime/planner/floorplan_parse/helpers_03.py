from __future__ import annotations

import math
from collections import Counter, defaultdict
from .constants import *

from .helpers_02 import window_mark_heights

from .runtime import root

def cluster_window_marks(marks: list) -> list:
    """Group 窗上/窗中/窗下 texts into one group per window, independent of sheet rotation.

    Nearest marks link first (single linkage) within a distance scaled to the
    drawing's own text pitch, and a group never takes a second mark of a kind
    it already has, so neighbouring windows' groups stay apart.
    """
    points = [m for m in marks if m.get("x") is not None and m.get("y") is not None]
    if not points:
        return []
    nearest = sorted(
        min(math.hypot(a["x"] - b["x"], a["y"] - b["y"]) for j, b in enumerate(points) if j != i)
        for i, a in enumerate(points)
    ) if len(points) > 1 else [0.0]
    link = max(400.0, min(1000.0, 2.5 * nearest[len(nearest) // 2]))
    group = list(range(len(points)))

    def root(i):
        while group[i] != i:
            group[i] = group[group[i]]
            i = group[i]
        return i

    edges = sorted(
        (math.hypot(a["x"] - b["x"], a["y"] - b["y"]), i, j)
        for i, a in enumerate(points)
        for j, b in enumerate(points)
        if i < j
    )
    kinds = {i: {m["kind"]} for i, m in enumerate(points)}
    for dist, i, j in edges:
        if dist > link:
            break
        ri, rj = root(i), root(j)
        if ri == rj or kinds[ri] & kinds[rj]:
            continue
        group[rj] = ri
        kinds[ri] |= kinds.pop(rj)
    clusters = defaultdict(list)
    for i, mark in enumerate(points):
        clusters[root(i)].append(mark)
    return list(clusters.values())

def anchor_marks_to_leaders(marks: list, leaders: list) -> int:
    """Move a mark's matching point to the far end of the leader drawn from its label.

    marks carry "label_points_local"; each leader is assigned to the label it
    starts at, so the mark matches the window/door/beam the leader points to.
    """
    anchored = 0
    for leader in leaders:
        if len(leader) < 2:
            continue
        best = None
        for index, mark in enumerate(marks):
            for label in mark.get("label_points_local") or []:
                for end, tip in ((leader[0], leader[-1]), (leader[-1], leader[0])):
                    dist = math.hypot(end[0] - label[0], end[1] - label[1])
                    if dist <= LEADER_LABEL_REACH_MM and (best is None or dist < best[0]):
                        best = (dist, index, tip)
        if best is None:
            continue
        _dist, index, tip = best
        mark = marks[index]
        if mark.get("leader_dist") is not None and mark["leader_dist"] <= _dist:
            continue
        mark["x_local"], mark["y_local"] = round(tip[0], 1), round(tip[1], 1)
        mark["leader_dist"] = round(_dist, 1)
        mark["anchored_by_leader"] = True
        anchored += 1
    return anchored

def _axis_param(line: dict, point: tuple) -> float:
    return (point[0] - line["p"][0]) * line["u"][0] + (point[1] - line["p"][1]) * line["u"][1]

def _normal_offset(line: dict, point: tuple) -> float:
    return -(point[0] - line["p"][0]) * line["u"][1] + (point[1] - line["p"][1]) * line["u"][0]

def _wall_line(wall: dict) -> dict | None:
    path = wall.get("path") or []
    if len(path) < 2:
        return None
    x1, y1 = float(path[0][0]), float(path[0][1])
    x2, y2 = float(path[1][0]), float(path[1][1])
    length = math.hypot(x2 - x1, y2 - y1)
    if length < 1.0:
        return None
    return {"wall": wall, "p": (x1, y1), "u": ((x2 - x1) / length, (y2 - y1) / length), "len": length}

def host_window_spans(wall_list: list, window_list: list, mark_list: list) -> list:
    """Host drawn window symbols on the wall they sit in; heights come from the nearest 窗 marks."""
    hosted = []
    for win in window_list or []:
        path = win.get("path")
        if not isinstance(path, list) or len(path) < 2:
            continue
        ends = [(float(path[0][0]), float(path[0][1])), (float(path[-1][0]), float(path[-1][1]))]
        center = ((ends[0][0] + ends[1][0]) / 2.0, (ends[0][1] + ends[1][1]) / 2.0)
        span_len = math.hypot(ends[1][0] - ends[0][0], ends[1][1] - ends[0][1])
        if span_len < 300.0:
            continue
        span_u = ((ends[1][0] - ends[0][0]) / span_len, (ends[1][1] - ends[0][1]) / span_len)
        best = None
        for wall in wall_list:
            line = _wall_line(wall)
            if line is None:
                continue
            if abs(line["u"][0] * span_u[1] - line["u"][1] * span_u[0]) > math.sin(math.radians(5.0)):
                continue
            dist = abs(_normal_offset(line, center))
            if dist > float(wall.get("thickness") or 120.0) / 2.0 + 60.0:
                continue
            if not 0.0 <= _axis_param(line, center) <= line["len"]:
                continue
            if best is None or dist < best[0]:
                best = (dist, wall, line)
        if best is None:
            continue
        _dist, wall, line = best
        d0, d1 = sorted(_axis_param(line, point) for point in ends)
        t_center = _axis_param(line, center)
        gap = next(
            (g for g in wall.get("opening_gaps", []) if g[0] - 1.0 <= t_center <= g[1] + 1.0),
            None,
        )
        if gap is not None:
            d0, d1 = float(gap[0]), float(gap[1])
        d0, d1 = max(0.0, d0), min(line["len"], d1)
        if d1 - d0 < 300.0:
            continue
        if any(
            other["host_wall"] == wall["wall_id"]
            and min(other["offset"] + other["width"], d1) - max(other["offset"], d0)
            > 0.5 * min(other["width"], d1 - d0)
            for other in hosted
        ):
            continue
        hosted.append(
            {
                "type": "window",
                "host_wall": wall["wall_id"],
                "offset": round(d0, 1),
                "width": round(d1 - d0, 1),
                "center": [round(center[0], 1), round(center[1], 1), 0.0],
                "source": "window_symbol_hosted",
                "symbol_layer": win.get("layer"),
                "bay_window": bool(win.get("vertex_count", 2) > 2),
            }
        )

    pairs = sorted(
        (math.hypot(float(m["x_local"]) - w["center"][0], float(m["y_local"]) - w["center"][1]), wi, mi)
        for wi, w in enumerate(hosted)
        for mi, m in enumerate(mark_list or [])
        if m.get("x_local") is not None and m.get("y_local") is not None
    )
    mark_for, used_marks = {}, set()
    for dist, wi, mi in pairs:
        if dist > WINDOW_MARK_MAX_DIST_MM or wi in mark_for or mi in used_marks:
            continue
        mark_for[wi] = mi
        used_marks.add(mi)
    for index, item in enumerate(hosted):
        mark = mark_list[mark_for[index]] if index in mark_for else None
        sill_h, height = window_mark_heights(mark)
        item.update(
            {
                "opening_id": f"window_{index + 1:03d}",
                "height": None if height is None else round(height, 1),
                "sill_height": None if sill_h is None else round(sill_h, 1),
                "height_source": "window_marks" if mark and height is not None else "unknown",
                "nearest_room": (mark or {}).get("nearest_room"),
                "confidence": 0.8 if mark else 0.6,
                "host_status": "hosted",
                "needs_confirmation": mark is None,
            }
        )
    return hosted

def drop_windows_covered_by_doors(windows: list, doors: list) -> list:
    """A door and a window on the same wall span are one opening; keep the door."""
    kept = []
    for window in windows or []:
        covered = False
        for door in doors or []:
            if door.get("host_wall") != window.get("host_wall"):
                continue
            overlap = min(float(door["offset"]) + float(door["width"]), float(window["offset"]) + float(window["width"])) - max(
                float(door["offset"]), float(window["offset"])
            )
            if overlap > 0.5 * min(float(door["width"]), float(window["width"])):
                covered = True
                break
        if not covered:
            kept.append(window)
    return kept

def register_sheet_copy(plan_points: list, copy_points: list, min_votes: int = 4):
    """Find the exact translation from a drawn plan to a copy of it on the same sheet.

    Each (plan point, copy point) pair votes for its offset; the drawn copy is an
    exact translation, so the true offset collects one vote per shared wall end.
    """
    votes = Counter(
        (round(cx - px), round(cy - py))
        for px, py in plan_points
        for cx, cy in copy_points
    )
    if not votes:
        return None
    (dx, dy), count = votes.most_common(1)[0]
    needed = max(min_votes, int(0.2 * min(len(plan_points), len(copy_points))))
    if count < needed:
        return None
    return float(dx), float(dy), count

def _greedy_nearest(items: list, marks: list, center_of, max_dist: float) -> dict:
    """Pair each item with at most one mark, nearest pairs first."""
    pairs = sorted(
        (math.hypot(float(m["x_local"]) - cx, float(m["y_local"]) - cy), i, j)
        for i, item in enumerate(items)
        if (center := center_of(item)) is not None
        for cx, cy in [center]
        for j, m in enumerate(marks)
        if m.get("x_local") is not None and m.get("y_local") is not None
    )
    chosen, used = {}, set()
    for dist, i, j in pairs:
        if dist > max_dist or i in chosen or j in used:
            continue
        chosen[i] = j
        used.add(j)
    return chosen

def _opening_center(opening: dict):
    center = opening.get("center")
    if isinstance(center, (list, tuple)) and len(center) >= 2:
        return float(center[0]), float(center[1])
    return None

def assign_door_heights(openings: list, door_marks: list) -> int:
    """Door heights from 门洞高 marks: nearest mark per door, else a consistent drawing-wide value."""
    marks = [m for m in door_marks or [] if isinstance(m.get("mm"), (int, float)) and 1500 <= m["mm"] <= 3500]
    doors = [o for o in openings if o.get("type") == "door"]
    chosen = _greedy_nearest(doors, marks, _opening_center, OPENING_MARK_MAX_DIST_MM)
    uniform = {m["mm"] for m in marks}
    marked = 0
    for index, door in enumerate(doors):
        if index in chosen:
            door["height"] = float(marks[chosen[index]]["mm"])
            door["height_source"] = "door_height_marks"
            marked += 1
        elif len(uniform) == 1:
            door["height"] = float(next(iter(uniform)))
            door["height_source"] = "uniform_door_height_marks"
            marked += 1
        else:
            if not isinstance(door.get("height"), (int, float)):
                door["height"] = None
            door["height_source"] = door.get("height_source") or "unknown"
    return marked

def _point_on(line: dict, t: float, offset: float = 0.0) -> tuple:
    (px, py), (ux, uy) = line["p"], line["u"]
    return (px + t * ux - offset * uy, py + t * uy + offset * ux)

