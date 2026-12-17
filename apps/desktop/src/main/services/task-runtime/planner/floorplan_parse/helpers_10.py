from __future__ import annotations

import math
from collections import Counter, defaultdict
from .constants import *

from .helpers_03 import _axis_param
from .helpers_09 import _near_any_line
from .helpers_03 import _normal_offset
from .helpers_03 import _point_on
from .helpers_09 import _subtract_spans
from .helpers_03 import _wall_line
from .helpers_12 import finish_paired_walls

def drop_crossed_fixture_outlines(walls: list, tol: float = 20.0) -> tuple:
    """Drop cabinet and fixture boxes that are drawn as a rectangle crossed by an X.

    Those outlines sit on the wall layer and pair into 50 mm full-height walls.
    The diagonals themselves would otherwise survive as single-line walls.
    """
    indexed = []
    for wall in walls:
        line = _wall_line(wall)
        indexed.append((wall, line))

    def endpoints(line):
        return line["p"], _point_on(line, line["len"])

    def is_diagonal(line):
        angle = abs(math.degrees(math.atan2(line["u"][1], line["u"][0]))) % 180.0
        return 15.0 < angle < 75.0 or 105.0 < angle < 165.0

    diagonals = [index for index, (_wall, line) in enumerate(indexed) if line is not None and is_diagonal(line)]
    drop = set()
    claimed = set()
    for left in range(len(diagonals)):
        for right in range(left + 1, len(diagonals)):
            ia, ib = diagonals[left], diagonals[right]
            if ia in claimed or ib in claimed:
                continue
            a, b = indexed[ia][1], indexed[ib][1]
            if abs(a["len"] - b["len"]) > max(40.0, 0.2 * max(a["len"], b["len"])):
                continue
            a0, a1 = endpoints(a)
            b0, b1 = endpoints(b)
            mid_a = ((a0[0] + a1[0]) / 2.0, (a0[1] + a1[1]) / 2.0)
            mid_b = ((b0[0] + b1[0]) / 2.0, (b0[1] + b1[1]) / 2.0)
            if math.hypot(mid_a[0] - mid_b[0], mid_a[1] - mid_b[1]) > tol:
                continue
            corners = (a0, a1, b0, b1)
            xs = [point[0] for point in corners]
            ys = [point[1] for point in corners]
            min_x, max_x, min_y, max_y = min(xs), max(xs), min(ys), max(ys)
            if max_x - min_x < 80.0 or max_y - min_y < 80.0:
                continue
            aligned = all(
                (abs(point[0] - min_x) <= tol or abs(point[0] - max_x) <= tol)
                and (abs(point[1] - min_y) <= tol or abs(point[1] - max_y) <= tol)
                for point in corners
            )
            if not aligned:
                continue
            drop.add(ia)
            drop.add(ib)
            claimed.add(ia)
            claimed.add(ib)
            sides = (
                ("h", min_y, min_x, max_x),
                ("h", max_y, min_x, max_x),
                ("v", min_x, min_y, max_y),
                ("v", max_x, min_y, max_y),
            )

            def continues_past(line, axis, start, end):
                line_mid = _point_on(line, line["len"] / 2.0)
                line_ends = endpoints(line)
                line_span = (line_ends[0][0], line_ends[1][0]) if axis == "h" else (line_ends[0][1], line_ends[1][1])
                for _other_wall, other in indexed:
                    if other is None or other is line:
                        continue
                    if axis == "h" and abs(other["u"][1]) > 0.08:
                        continue
                    if axis == "v" and abs(other["u"][0]) > 0.08:
                        continue
                    other_mid = _point_on(other, other["len"] / 2.0)
                    if axis == "h" and abs(other_mid[1] - line_mid[1]) > 8.0:
                        continue
                    if axis == "v" and abs(other_mid[0] - line_mid[0]) > 8.0:
                        continue
                    o0, o1 = endpoints(other)
                    span = (o0[0], o1[0]) if axis == "h" else (o0[1], o1[1])
                    gap = max(min(span) - max(line_span), min(line_span) - max(span), 0.0)
                    if gap > 30.0:
                        continue
                    if min(span) < start - 100.0 or max(span) > end + 100.0:
                        return True
                return False

            for index, (_wall, line) in enumerate(indexed):
                if index in drop or line is None:
                    continue
                horizontal = abs(line["u"][1]) <= 0.08
                vertical = abs(line["u"][0]) <= 0.08
                if not horizontal and not vertical:
                    continue
                mid = _point_on(line, line["len"] / 2.0)
                for axis, fixed, start, end in sides:
                    on_inner = (
                        axis == "h" and horizontal and abs(mid[1] - fixed) <= tol and start - tol <= mid[0] <= end + tol
                    ) or (
                        axis == "v" and vertical and abs(mid[0] - fixed) <= tol and start - tol <= mid[1] <= end + tol
                    )
                    if on_inner and line["len"] <= (end - start) + 40.0:
                        drop.add(index)
                        continue
                    # Cabinet outlines sit a short margin outside the crossed box.
                    # A real wall continues past that box; a cabinet edge does not.
                    halo = 20.0 <= abs((mid[1] if axis == "h" else mid[0]) - fixed) <= 90.0
                    along = start - 40.0 <= (mid[0] if axis == "h" else mid[1]) <= end + 40.0
                    same_axis = (axis == "h" and horizontal) or (axis == "v" and vertical)
                    if same_axis and halo and along and line["len"] <= (end - start) + 120.0 and not continues_past(line, axis, start, end):
                        drop.add(index)
    kept = [wall for index, (wall, _line) in enumerate(indexed) if index not in drop]
    return kept, len(drop)


def pair_wall_faces(walls: list) -> tuple:
    """Turn CAD double-line wall faces into centerline walls whose thickness is the line spacing.

    Without this every face line becomes its own thin solid, end caps become
    perpendicular fins, and the drawn wall thickness is lost.
    """
    walls, dropped_fixture_outlines = drop_crossed_fixture_outlines(walls)
    lines = [line for line in (_wall_line(w) for w in walls) if line is not None]

    def touches_end(line, point, tol=15.0):
        return min(
            math.hypot(point[0] - line["p"][0], point[1] - line["p"][1]),
            math.hypot(point[0] - _point_on(line, line["len"])[0], point[1] - _point_on(line, line["len"])[1]),
        ) <= tol

    def is_end_cap(index):
        cap = lines[index]
        if cap["len"] > WALL_CAP_MAX_MM:
            return False
        ends = (cap["p"], _point_on(cap, cap["len"]))
        sides = []
        for end in ends:
            arms = [
                other
                for k, other in enumerate(lines)
                if k != index
                and other["len"] > cap["len"] + 5.0
                and abs(cap["u"][0] * other["u"][0] + cap["u"][1] * other["u"][1]) < 0.1
                and touches_end(other, end)
            ]
            if not arms:
                return False
            sides.append(arms)
        for arm_a in sides[0]:
            for arm_b in sides[1]:
                far_a = _point_on(arm_a, arm_a["len"] / 2.0)
                far_b = _point_on(arm_b, arm_b["len"] / 2.0)
                if _normal_offset(cap, far_a) * _normal_offset(cap, far_b) > 0:
                    return True
        return False

    caps = {index for index in range(len(lines)) if is_end_cap(index)}
    candidates = []
    for i, a in enumerate(lines):
        if i in caps:
            continue
        for j in range(i + 1, len(lines)):
            if j in caps:
                continue
            b = lines[j]
            cross = a["u"][0] * b["u"][1] - a["u"][1] * b["u"][0]
            if abs(cross) > WALL_FACE_PARALLEL_SIN:
                continue
            offset = _normal_offset(a, b["p"])
            if not WALL_FACE_PAIR_MIN_MM <= abs(offset) <= WALL_FACE_PAIR_MAX_MM:
                continue
            t0, t1 = sorted((_axis_param(a, b["p"]), _axis_param(a, _point_on(b, b["len"]))))
            overlap = min(a["len"], t1) - max(0.0, t0)
            if overlap < WALL_FACE_MIN_OVERLAP_MM:
                continue
            candidates.append((abs(offset), -overlap, i, j))

    partners = defaultdict(list)
    for distance, _overlap, i, j in candidates:
        partners[i].append(j)
        partners[j].append(i)

    def projected_span(base, other):
        s0, s1 = sorted((_axis_param(base, other["p"]), _axis_param(base, _point_on(other, other["len"]))))
        return max(0.0, s0), min(base["len"], s1)

    def nested_inside_thicker_wall(i, j):
        # When a farther parallel face exists and either this pair or the strip
        # beyond it is thinner than any real wall, the line in the middle is a
        # finish, frame or sill line inside one thicker wall body.
        for near, far in ((i, j), (j, i)):
            base, inner = lines[near], lines[far]
            inner_offset = _normal_offset(base, inner["p"])
            lo, hi = projected_span(base, inner)
            for k in partners[near]:
                if k == far:
                    continue
                outer_offset = _normal_offset(base, lines[k]["p"])
                if outer_offset * inner_offset <= 0 or abs(outer_offset) < abs(inner_offset) + 20.0:
                    continue
                if min(abs(inner_offset), abs(outer_offset) - abs(inner_offset)) >= WALL_SLIVER_MM:
                    continue
                k_lo, k_hi = projected_span(base, lines[k])
                if min(hi, k_hi) - max(lo, k_lo) >= 0.5 * max(hi - lo, 1.0):
                    return True
        return False

    candidates = sorted(
        (nested_inside_thicker_wall(i, j), distance, overlap, i, j)
        for distance, overlap, i, j in candidates
    )

    claimed = [[] for _ in lines]
    pieces = []
    absorbed_inner_lines = set()

    def absorb_lines_inside(a, offset, s0, s1, skip):
        lo_off, hi_off = sorted((0.0, offset))
        for m, inner in enumerate(lines):
            if m in skip or m in caps:
                continue
            cross = a["u"][0] * inner["u"][1] - a["u"][1] * inner["u"][0]
            if abs(cross) > WALL_FACE_PARALLEL_SIN:
                continue
            inner_offset = _normal_offset(a, inner["p"])
            if not lo_off + 5.0 < inner_offset < hi_off - 5.0:
                continue
            m0, m1 = projected_span(a, inner)
            o0, o1 = max(s0, m0), min(s1, m1)
            if o1 - o0 < 1.0:
                continue
            claimed[m].append(tuple(sorted((_axis_param(inner, _point_on(a, o0)), _axis_param(inner, _point_on(a, o1))))))
            absorbed_inner_lines.add(m)

    for _nested, _distance, _overlap, i, j in candidates:
        a, b = lines[i], lines[j]
        offset = _normal_offset(a, b["p"])
        t0, t1 = sorted((_axis_param(a, b["p"]), _axis_param(a, _point_on(b, b["len"]))))
        taken_on_b = [
            tuple(sorted((_axis_param(a, _point_on(b, s0)), _axis_param(a, _point_on(b, s1)))))
            for s0, s1 in claimed[j]
        ]
        free = _subtract_spans((max(0.0, t0), min(a["len"], t1)), sorted(claimed[i] + taken_on_b))
        for s0, s1 in free:
            if s1 - s0 < WALL_FACE_MIN_OVERLAP_MM:
                continue
            claimed[i].append((s0, s1))
            claimed[j].append(
                tuple(sorted((_axis_param(b, _point_on(a, s0)), _axis_param(b, _point_on(a, s1)))))
            )
            absorb_lines_inside(a, offset, s0, s1, {i, j})
            pieces.append(
                {
                    "start": _point_on(a, s0, offset / 2.0),
                    "end": _point_on(a, s1, offset / 2.0),
                    "thickness": round(abs(offset), 1),
                    "source": a["wall"],
                }
            )

    def piece_line(piece):
        return _wall_line({"path": [piece["start"], piece["end"]]})

    def face_covers(line, t_start, t_end, half):
        for face in lines:
            cross = line["u"][0] * face["u"][1] - line["u"][1] * face["u"][0]
            if abs(cross) > WALL_FACE_PARALLEL_SIN:
                continue
            if abs(abs(_normal_offset(line, face["p"])) - half) > 5.0:
                continue
            f0, f1 = sorted((_axis_param(line, face["p"]), _axis_param(line, _point_on(face, face["len"]))))
            if f0 <= t_start + 5.0 and f1 >= t_end - 5.0:
                return True
        return False

    merged = True
    while merged:
        merged = False
        for i in range(len(pieces)):
            a = piece_line(pieces[i])
            if a is None:
                continue
            for j in range(i + 1, len(pieces)):
                b = piece_line(pieces[j])
                if b is None or abs(pieces[i]["thickness"] - pieces[j]["thickness"]) > 5.0:
                    continue
                cross = a["u"][0] * b["u"][1] - a["u"][1] * b["u"][0]
                if abs(cross) > WALL_FACE_PARALLEL_SIN or abs(_normal_offset(a, b["p"])) > 5.0:
                    continue
                b0, b1 = sorted((_axis_param(a, b["p"]), _axis_param(a, _point_on(b, b["len"]))))
                gap_start, gap_end = (a["len"], b0) if b0 >= a["len"] else (b1, 0.0)
                if b0 < a["len"] and b1 > 0.0:
                    gap_start = gap_end = 0.0
                if gap_end - gap_start > WALL_FACE_JOIN_GAP_MM:
                    continue
                if gap_end > gap_start and not face_covers(
                    a, gap_start, gap_end, pieces[i]["thickness"] / 2.0
                ):
                    continue
                lo, hi = min(0.0, b0), max(a["len"], b1)
                pieces[i]["start"] = _point_on(a, lo)
                pieces[i]["end"] = _point_on(a, hi)
                pieces.pop(j)
                merged = True
                break
            if merged:
                break

    piece_lines = [piece_line(piece) for piece in pieces]
    for index, piece in enumerate(pieces):
        line = piece_lines[index]
        if line is None:
            continue
        for end_key in ("start", "end"):
            end_t = 0.0 if end_key == "start" else line["len"]
            best = None
            for other_index, other in enumerate(piece_lines):
                if other is None or other_index == index:
                    continue
                denom = line["u"][0] * other["u"][1] - line["u"][1] * other["u"][0]
                if abs(denom) < math.sin(math.radians(20.0)):
                    continue
                dx, dy = other["p"][0] - line["p"][0], other["p"][1] - line["p"][1]
                t_hit = (dx * other["u"][1] - dy * other["u"][0]) / denom
                move = t_hit - end_t
                if abs(move) > pieces[other_index]["thickness"] / 2.0 + WALL_SNAP_SLACK_MM:
                    continue
                if (end_key == "start" and t_hit > line["len"] - 50.0) or (
                    end_key == "end" and t_hit < 50.0
                ):
                    continue
                s_hit = _axis_param(other, _point_on(line, t_hit))
                reach = piece["thickness"] / 2.0 + WALL_SNAP_SLACK_MM
                if not -reach <= s_hit <= other["len"] + reach:
                    continue
                if best is None or abs(move) < abs(best):
                    best = move
            if best is not None:
                piece[end_key] = _point_on(line, end_t + best)

    # L corners: the owner (horizontal first, then longer, as SketchUp butt
    # alignment decides) runs on to the other wall's outer face; the other
    # wall is later butted onto the owner's inner face.
    def owner_rank(piece):
        dx = abs(piece["end"][0] - piece["start"][0])
        dy = abs(piece["end"][1] - piece["start"][1])
        return (dx >= dy, math.hypot(dx, dy))

    extensions = {}
    for i, a in enumerate(pieces):
        for j in range(i + 1, len(pieces)):
            b = pieces[j]
            for a_key in ("start", "end"):
                for b_key in ("start", "end"):
                    if math.hypot(a[a_key][0] - b[b_key][0], a[a_key][1] - b[b_key][1]) > 5.0:
                        continue
                    line_a, line_b = piece_line(a), piece_line(b)
                    if line_a is None or line_b is None:
                        continue
                    sin = abs(line_a["u"][0] * line_b["u"][1] - line_a["u"][1] * line_b["u"][0])
                    if sin < math.sin(math.radians(20.0)):
                        continue
                    owner, owner_key, other = (a, a_key, b) if owner_rank(a) >= owner_rank(b) else (b, b_key, a)
                    key = (id(owner), owner_key)
                    extensions[key] = (owner, owner_key, max(
                        extensions.get(key, (None, None, 0.0))[2], other["thickness"] / 2.0 / sin
                    ))
    for owner, owner_key, amount in extensions.values():
        line = piece_line(owner)
        if line is None:
            continue
        if owner_key == "start":
            owner["start"] = _point_on(line, -amount)
        else:
            owner["end"] = _point_on(line, line["len"] + amount)

    paired, report = finish_paired_walls(lines, caps, claimed, pieces, absorbed_inner_lines)
    report["dropped_fixture_outline_count"] = dropped_fixture_outlines
    return paired, report

