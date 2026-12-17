"""Rebuild CAD room polygons from wall segments. Do not invent closing walls."""

from __future__ import annotations

import math
from collections import defaultdict


def _segments(walls: list[dict]) -> list[tuple[tuple[float, float], tuple[float, float], float]]:
    found = []
    for wall in walls:
        path = wall.get("path") or []
        if len(path) < 2:
            continue
        start = (float(path[0][0]), float(path[0][1]))
        end = (float(path[-1][0]), float(path[-1][1]))
        if math.hypot(end[0] - start[0], end[1] - start[1]) < 1:
            continue
        found.append((start, end, float(wall.get("thickness") or 0)))
    return found


def _bounds(segments: list) -> tuple[float, float, float, float] | None:
    if not segments:
        return None
    xs = [point[0] for start, end, _thickness in segments for point in (start, end)]
    ys = [point[1] for start, end, _thickness in segments for point in (start, end)]
    return min(xs), min(ys), max(xs), max(ys)


def _near_segment(x: float, y: float, start: tuple[float, float], end: tuple[float, float], reach: float) -> bool:
    dx, dy = end[0] - start[0], end[1] - start[1]
    length2 = dx * dx + dy * dy
    if length2 <= 1e-6:
        return math.hypot(x - start[0], y - start[1]) <= reach
    t = max(0.0, min(1.0, ((x - start[0]) * dx + (y - start[1]) * dy) / length2))
    return math.hypot(x - (start[0] + t * dx), y - (start[1] + t * dy)) <= reach


def _outline(cells: list[tuple[int, int]], min_x: float, min_y: float, cell: float) -> list[list[float]]:
    filled = set(cells)
    edges = []
    for cx, cy in filled:
        if (cx, cy - 1) not in filled:
            edges.append(((cx, cy), (cx + 1, cy)))
        if (cx + 1, cy) not in filled:
            edges.append(((cx + 1, cy), (cx + 1, cy + 1)))
        if (cx, cy + 1) not in filled:
            edges.append(((cx + 1, cy + 1), (cx, cy + 1)))
        if (cx - 1, cy) not in filled:
            edges.append(((cx, cy + 1), (cx, cy)))
    nxt = defaultdict(list)
    for start, end in edges:
        nxt[start].append(end)
    if not nxt:
        return []
    start = min(nxt)
    polygon = [start]
    current = start
    guard = 0
    while guard < len(edges) + 2:
        options = nxt.get(current) or []
        if not options:
            break
        nxt_point = options.pop(0)
        if nxt_point == start:
            break
        polygon.append(nxt_point)
        current = nxt_point
        guard += 1
    return [[min_x + x * cell, min_y + y * cell] for x, y in polygon]


def _gap_candidates(segments: list, limit: float = 80.0) -> list[dict]:
    ends = []
    for index, (start, end, _thickness) in enumerate(segments):
        ends.append((index, start))
        ends.append((index, end))
    found = []
    for i, (ia, pa) in enumerate(ends):
        for ib, pb in ends[i + 1 :]:
            if ia == ib:
                continue
            dist = math.hypot(pa[0] - pb[0], pa[1] - pb[1])
            if 1 < dist <= limit:
                found.append({"from": [pa[0], pa[1]], "to": [pb[0], pb[1]], "gap_mm": round(dist, 1), "closed": False})
    return found[:40]


def reconstruct_cad_rooms(walls: list[dict], labels: list[dict], openings: list[dict] | None = None) -> dict:
    segments = _segments(walls)
    bounds = _bounds(segments)
    if bounds is None:
        return {"rooms": [], "status": "incomplete", "reason": "没有墙段", "forced_closure": False}
    min_x, min_y, max_x, max_y = bounds
    span = max(max_x - min_x, max_y - min_y, 1.0)
    cell = max(span / 240.0, 20.0)
    width = int(math.ceil((max_x - min_x) / cell)) + 3
    height = int(math.ceil((max_y - min_y) / cell)) + 3
    blocked = [[False] * width for _ in range(height)]
    for start, end, thickness in segments:
        steps = max(int(math.hypot(end[0] - start[0], end[1] - start[1]) / cell), 1)
        reach = max(thickness / 2.0, cell)
        for step in range(steps + 1):
            t = step / steps
            x = start[0] + (end[0] - start[0]) * t
            y = start[1] + (end[1] - start[1]) * t
            gx = int((x - min_x) / cell) + 1
            gy = int((y - min_y) / cell) + 1
            radius = max(1, int(math.ceil(reach / cell)))
            for yy in range(max(0, gy - radius), min(height, gy + radius + 1)):
                for xx in range(max(0, gx - radius), min(width, gx + radius + 1)):
                    px = min_x + (xx - 1) * cell
                    py = min_y + (yy - 1) * cell
                    if _near_segment(px, py, start, end, reach):
                        blocked[yy][xx] = True
    for opening in openings or []:
        center = opening.get("center")
        host = opening.get("host_wall")
        if not isinstance(center, list) or len(center) < 2 or not host:
            continue
        gx = int((float(center[0]) - min_x) / cell) + 1
        gy = int((float(center[1]) - min_y) / cell) + 1
        if 0 <= gx < width and 0 <= gy < height:
            blocked[gy][gx] = True

    rooms = []
    occupied = {}
    for index, label in enumerate(labels, start=1):
        x, y = label.get("x"), label.get("y")
        room = {
            "id": label.get("id") or f"room_{index:03d}",
            "name": label.get("name"),
            "closure_status": "unresolved",
            "boundary_source": "cad_wall_segments",
            "polygon": None,
            "needs_confirmation": True,
        }
        if not isinstance(x, (int, float)) or not isinstance(y, (int, float)):
            rooms.append(room)
            continue
        sx = int((float(x) - min_x) / cell) + 1
        sy = int((float(y) - min_y) / cell) + 1
        if not (0 <= sx < width and 0 <= sy < height) or blocked[sy][sx]:
            room["closure_status"] = "incomplete"
            rooms.append(room)
            continue
        seen = set()
        stack = [(sx, sy)]
        leaked = False
        cells = []
        while stack:
            cx, cy = stack.pop()
            if (cx, cy) in seen:
                continue
            seen.add((cx, cy))
            if cx <= 0 or cy <= 0 or cx >= width - 1 or cy >= height - 1:
                leaked = True
                break
            if blocked[cy][cx]:
                continue
            cells.append((cx, cy))
            stack.extend(((cx + 1, cy), (cx - 1, cy), (cx, cy + 1), (cx, cy - 1)))
        if leaked or len(cells) < 4:
            room["closure_status"] = "open_space" if leaked else "incomplete"
            rooms.append(room)
            continue
        signature = frozenset(cells)
        if signature in occupied:
            room["closure_status"] = "duplicate"
            room["duplicate_of"] = occupied[signature]
            rooms.append(room)
            continue
        occupied[signature] = room["id"]
        room["polygon"] = _outline(cells, min_x, min_y, cell)
        room["closure_status"] = "closed" if len(room["polygon"]) >= 3 else "incomplete"
        rooms.append(room)
    return {
        "rooms": rooms,
        "cell_mm": cell,
        "forced_closure": False,
        "gap_candidates": _gap_candidates(segments),
        "boundary_source": "cad_wall_segments",
    }
